import { SegmentedControl, Stack, Text } from "@earendil-works/elanor-react";
import type { CSSProperties } from "react";
import styles from "./web.module.css";

/** One choice of a few, on a track whose highlight slides to it. Choosing is the whole action: there is no Save. */
export function Slider<Value extends string>({ label, options, value, readOnly, onPick }: {
  label: string;
  options: readonly { readonly value: Value; readonly label: string }[];
  value: Value;
  readOnly: boolean;
  onPick: (value: Value) => void;
}) {
  const index = options.findIndex((option) => option.value === value);
  return (
    <Stack align="stretch" gap="small">
      <Text>{label}</Text>
      <SegmentedControl.Root<Value> aria-label={label} className={styles.slider} value={[value]} disabled={readOnly}
        style={{ "--count": options.length, "--index": index } as CSSProperties}
        onValueChange={([next]) => { if (next !== undefined) onPick(next); }}>
        {options.map((option) => (
          <SegmentedControl.Item key={option.value} value={option.value} data-choice={option.value}>
            {option.label}
          </SegmentedControl.Item>
        ))}
      </SegmentedControl.Root>
    </Stack>
  );
}
