// TinyASR (WebAssembly) on its own threads: decoding and Atomics.wait both block, so neither may run on the server's.
// Plain JavaScript: Roam reads it from the plugin's folder, outside the facet bundle. The same file is the recognizer
// thread and, with `workerData.helper`, each of the threads that share its parallel steps.
// The glue follows web/index.html of https://github.com/dkaraush/tinyasr (Apache-2.0).
import { readFile } from "node:fs/promises";
import { setImmediate as yieldToMessages } from "node:timers/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { gunzipSync } from "node:zlib";

const SPIN = 2000; // checks before sleeping: the next step usually comes within microseconds
const STACK = 1 << 20;
const CLIP_CHUNK = 5 * 16_000; // between chunks a clip can be cancelled
const now = () => performance.now() / 1000;

// ctl: [0] step, [1] tasks, [2] next task, [3] helpers done, [4] task, [5] context
function runTasks(ctl, run) {
	const count = ctl[1], task = ctl[4], context = ctl[5];
	for (;;) {
		const i = Atomics.add(ctl, 2, 1);
		if (i >= count) break;
		run(task, context, i);
	}
}

function helper({ module, memory, ctl, top, tls }) {
	const nested = () => { throw new Error("nested parallel step"); };
	const x = new WebAssembly.Instance(module, { env: { memory, now, parallel_for: nested } }).exports;
	x.__stack_pointer.value = top;
	x.__wasm_init_tls(tls);
	parentPort.postMessage("up");
	let seen = 0;
	// Loops until the recognizer thread is terminated, which ends this one too.
	for (;;) {
		for (let k = 0; Atomics.load(ctl, 0) === seen; k++) if (k > SPIN) Atomics.wait(ctl, 0, seen);
		seen = Atomics.load(ctl, 0);
		runTasks(ctl, x.tinyasr_web_task);
		Atomics.add(ctl, 3, 1);
		Atomics.notify(ctl, 3);
	}
}

async function load({ wasm, model, vad, language, threads }) {
	const [code, asr, silero] = await Promise.all([wasm, model, vad].map((path) => readFile(path)));
	const memory = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
	const ctl = new Int32Array(new SharedArrayBuffer(64));
	let x, helpers = 0;
	function parallel_for(count, task, context) {
		ctl[1] = count;
		ctl[4] = task;
		ctl[5] = context;
		Atomics.store(ctl, 2, 0);
		Atomics.store(ctl, 3, 0);
		Atomics.add(ctl, 0, 1);
		Atomics.notify(ctl, 0);
		runTasks(ctl, x.tinyasr_web_task);
		for (let k = 0, done; (done = Atomics.load(ctl, 3)) < helpers; k++) if (k > SPIN) Atomics.wait(ctl, 3, done, 1);
	}
	const module = new WebAssembly.Module(code);
	x = new WebAssembly.Instance(module, { env: { memory, now, parallel_for } }).exports;
	await Promise.all(Array.from({ length: threads - 1 }, () => new Promise((resolve, reject) => {
		const top = x.tinyasr_alloc(STACK) + STACK;
		const tls = x.tinyasr_alloc(x.__tls_size.value);
		const thread = new Worker(new URL(import.meta.url), { workerData: { helper: { module, memory, ctl, top, tls } } });
		thread.once("message", resolve);
		thread.once("error", reject);
		// A helper that dies would leave a parallel step waiting for ever.
		thread.once("exit", () => process.exit(1));
	})));
	helpers = threads - 1;

	// Views are made at each use: the memory may have grown.
	const bytes = () => new Uint8Array(memory.buffer);
	function put(data) {
		const pointer = x.tinyasr_alloc(data.length);
		bytes().set(data, pointer);
		return pointer;
	}
	const cstr = (text) => put(Buffer.from(`${text}\0`));
	function str(pointer) {
		const m = bytes();
		let end = pointer;
		while (m[end]) end++;
		return Buffer.from(m.slice(pointer, end)).toString();
	}
	const inflate = (data) => (data[0] === 0x1f && data[1] === 0x8b ? gunzipSync(data) : data);

	const error = x.tinyasr_alloc(512);
	const asrBytes = inflate(asr), vadBytes = inflate(silero);
	const asrPointer = put(asrBytes), vadPointer = put(vadBytes);
	const models = x.tinyasr_load(asrPointer, asrBytes.length, vadPointer, vadBytes.length, error, 512);
	x.tinyasr_dealloc(asrPointer, asrBytes.length);
	x.tinyasr_dealloc(vadPointer, vadBytes.length);
	if (!models) throw new Error(str(error));
	if (helpers) x.tinyasr_set_parallel_for(models, x.tinyasr_web_parallel_for(), 0, threads);
	const lang = cstr(language);

	// 16 kHz PCM16 as floats in the module's memory, for one call.
	function withAudio(pcm, use) {
		const size = pcm.length * 4;
		const pointer = x.tinyasr_alloc(size);
		const floats = new Float32Array(memory.buffer, pointer, pcm.length);
		for (let i = 0; i < pcm.length; i++) floats[i] = pcm[i] / 32768;
		try {
			return use(pointer, pcm.length);
		} finally {
			x.tinyasr_dealloc(pointer, size);
		}
	}
	function setContext(target, set, context) {
		if (!context) return;
		const data = Buffer.from(`${context}\0`);
		const pointer = put(data);
		set(target, pointer, 0, 0, 1.0);
		x.tinyasr_dealloc(pointer, data.length);
	}
	function started(object) {
		if (!object) throw new Error(str(error) || "recognition could not start");
		return object;
	}

	return {
		session(context) {
			// Default beam; low_cpu refreshes live text greedily and keeps the full beam for finished sentences.
			const session = started(x.tinyasr_session_new(models, lang, x.tinyasr_clock(), 0, 1, error, 512));
			setContext(session, x.tinyasr_session_set_context, context);
			const committed = [];
			let pending = [];
			function apply(pointer) {
				for (const event of JSON.parse(str(pointer) || "[]")) {
					if (event.type === "commit") committed.push(...event.words.map((word) => word.text));
					else if (event.type === "replace") committed.splice(0, committed.length, ...event.words.map((word) => word.text));
					else if (event.type === "partial") pending = [...event.open, ...event.tail].map((word) => word.text);
				}
			}
			return {
				push(pcm) {
					apply(withAudio(pcm, (pointer, length) => x.tinyasr_session_push(session, pointer, length)));
					return [...committed, ...pending].join(" ");
				},
				finish() {
					apply(x.tinyasr_session_finish(session));
					return committed.join(" ");
				},
				free: () => x.tinyasr_session_free(session),
			};
		},
		async clip(pcm, context, cancelled) {
			const file = started(x.tinyasr_file_new(models, lang, 0, error, 512));
			const words = [];
			const drain = () => {
				for (let piece; (piece = x.tinyasr_file_next(file));) words.push(...JSON.parse(str(piece)).map((word) => word.text));
			};
			try {
				setContext(file, x.tinyasr_file_set_context, context);
				for (let offset = 0; offset < pcm.length; offset += CLIP_CHUNK) {
					await yieldToMessages();
					if (cancelled()) return "";
					withAudio(pcm.subarray(offset, offset + CLIP_CHUNK), (pointer, length) => x.tinyasr_file_push(file, pointer, length));
					drain();
				}
				x.tinyasr_file_finish(file);
				drain();
				return words.join(" ");
			} finally {
				x.tinyasr_file_free(file);
			}
		},
	};
}

/**
 * The parent sends one recording at a time, by `id`: `clip`, or `session`, then `push`es and `finish`; `cancel` drops
 * either. The answers are `ready` once, then `partial`, `result` and `error` with the recording's id.
 */
async function serve() {
	const recognizer = await load(workerData);
	const cancelled = new Set();
	let live;
	function drop() {
		live?.session.free();
		live = undefined;
	}
	parentPort.on("message", (message) => {
		const { type, id } = message;
		void (async () => {
			try {
				if (type === "clip") {
					const transcript = await recognizer.clip(message.pcm, message.context, () => cancelled.has(id));
					if (!cancelled.delete(id)) parentPort.postMessage({ type: "result", id, transcript });
				} else if (type === "session") {
					drop();
					live = { id, session: recognizer.session(message.context), text: "" };
				} else if (type === "cancel") {
					if (live?.id === id) drop();
					else cancelled.add(id);
				} else if (live?.id !== id) {
					return;
				} else if (type === "push") {
					const text = live.session.push(message.pcm);
					if (text !== live.text) parentPort.postMessage({ type: "partial", id, text: (live.text = text) });
				} else if (type === "finish") {
					const transcript = live.session.finish();
					drop();
					parentPort.postMessage({ type: "result", id, transcript });
				}
			} catch (error) {
				// A trap may leave the module's state broken: the parent starts a new thread.
				parentPort.postMessage({ type: "error", id, message: String(error?.message ?? error) });
			}
		})();
	});
	parentPort.postMessage({ type: "ready" });
}

if (!isMainThread) {
	if (workerData.helper) helper(workerData.helper);
	else await serve();
}
