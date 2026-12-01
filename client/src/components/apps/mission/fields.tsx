import { useEffect, useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

interface NumberFieldProps {
  label: string;
  value: number | null;
  onChange: (value: number | null) => void;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  /** Allow clearing the field (value null). */
  optional?: boolean;
  placeholder?: string;
  className?: string;
  decimals?: number;
}

/**
 * Numeric input that keeps the text the user is typing ("1.", "-") and only
 * reports parsed, in-range values. Out-of-range input is shown in red and not
 * applied, so the plan never holds a half-typed number.
 */
export function NumberField({ label, value, onChange, unit, min, max, step, optional, placeholder, className, decimals }: NumberFieldProps) {
  const id = useId();
  const format = (v: number | null) => (v == null ? "" : decimals != null ? String(Number(v.toFixed(decimals))) : String(v));
  const [text, setText] = useState(format(value));
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    const parsed = text.trim() === "" ? null : Number(text);
    if (parsed !== value) {
      setText(format(value));
      setInvalid(false);
    }
    // Only resync when the value changes from outside.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const commit = (next: string) => {
    setText(next);
    if (next.trim() === "") {
      if (optional) {
        setInvalid(false);
        onChange(null);
      } else setInvalid(true);
      return;
    }
    const parsed = Number(next);
    const ok = Number.isFinite(parsed) && (min == null || parsed >= min) && (max == null || parsed <= max);
    setInvalid(!ok);
    if (ok) onChange(parsed);
  };

  return (
    <div className={cn("space-y-1", className)}>
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
        {unit ? ` (${unit})` : ""}
      </Label>
      <Input
        id={id}
        inputMode="decimal"
        value={text}
        placeholder={placeholder}
        step={step}
        onChange={(e) => commit(e.target.value)}
        onBlur={() => {
          if (invalid) {
            setText(format(value));
            setInvalid(false);
          }
        }}
        className={cn("h-8", invalid && "border-destructive focus-visible:ring-destructive")}
        aria-invalid={invalid}
      />
    </div>
  );
}
