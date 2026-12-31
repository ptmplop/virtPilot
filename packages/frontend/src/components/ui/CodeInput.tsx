import { forwardRef } from 'react';
import { Input } from '@/components/ui/Input';

interface CodeInputProps {
  label: string;
  value: string;
  onChange: (code: string) => void;
  /** Enter, once all six digits are there. */
  onEnter: () => void;
  error?: string;
}

/** The six digits an authenticator shows. Apps copy them as "123 456", so what isn't a digit is dropped. */
export const CodeInput = forwardRef<HTMLInputElement, CodeInputProps>(({ label, value, onChange, onEnter, error }, ref) => (
  <Input
    ref={ref}
    label={label}
    type="text"
    inputMode="numeric"
    autoComplete="one-time-code"
    placeholder="000000"
    value={value}
    onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
    onKeyDown={(e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (value.length === 6) onEnter();
    }}
    error={error}
  />
));
CodeInput.displayName = 'CodeInput';
