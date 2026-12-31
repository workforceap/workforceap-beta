import type { InputHTMLAttributes } from 'react';

function cx(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(' ');
}

type BaseProps = {
  label?: string;
  hint?: string;
  error?: string;
  className?: string;
};

export function PortalInput({
  label,
  hint,
  error,
  className,
  id,
  ...props
}: BaseProps & Omit<InputHTMLAttributes<HTMLInputElement>, 'className'>) {
  const inputId = id ?? props.name;
  const describedById = hint || error ? `${inputId ?? 'portal-input'}__hint` : undefined;
  return (
    <label className={cx('portal-field', className)}>
      {label ? <span className="portal-field__label">{label}</span> : null}
      <input
        id={inputId}
        className={cx('portal-input', error && 'portal-input--error')}
        aria-invalid={!!error}
        aria-describedby={describedById}
        {...props}
      />
      {hint || error ? (
        <span id={describedById} className={cx('portal-field__hint', error && 'portal-field__hint--error')}>
          {error ?? hint}
        </span>
      ) : null}
    </label>
  );
}

