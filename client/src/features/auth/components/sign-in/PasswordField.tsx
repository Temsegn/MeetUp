import React from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';
import { SIGN_IN_COPY } from '../../constants/sign-in.constants';

type Props = {
  id?: string;
  value: string;
  error?: string;
  visible: boolean;
  onChange: (value: string) => void;
  onToggleVisible: () => void;
};

const inputClass =
  'h-12 w-full rounded-xl border border-[#E2E8F0] bg-white py-0 pl-10 pr-12 text-[0.9375rem] text-[#0F172A] caret-[#016BE6] outline-none placeholder:text-[#94A3B8] hover:border-slate-300 focus:border-[#016BE6] focus:shadow-[0_0_0_3px_rgba(1,107,230,0.12)]';

export const PasswordField: React.FC<Props> = ({
  id = 'signin-password',
  value,
  error,
  visible,
  onChange,
  onToggleVisible,
}) => (
  <div className="mb-3.5">
    <label className="sr-only" htmlFor={id}>
      {SIGN_IN_COPY.passwordLabel}
    </label>
    <div className="relative flex items-center">
      <span className="pointer-events-none absolute left-3.5 z-10 flex size-4 items-center justify-center" aria-hidden>
        <Lock size={16} strokeWidth={1.75} className="text-[#94A3B8]" aria-hidden />
      </span>
      <input
        id={id}
        name="password"
        type={visible ? 'text' : 'password'}
        className={`${inputClass}${error ? ' border-red-600' : ''}`}
        placeholder={SIGN_IN_COPY.passwordPlaceholder}
        autoComplete="current-password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        required
      />
      <button
        type="button"
        className="absolute right-1.5 flex size-9 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent p-0 text-[#94A3B8] hover:bg-slate-100 hover:text-[#64748B] focus-visible:outline-2 focus-visible:outline-[#016BE6]"
        onClick={onToggleVisible}
        aria-label={visible ? 'Hide password' : 'Show password'}
      >
        {visible ? (
          <EyeOff size={16} strokeWidth={1.75} aria-hidden />
        ) : (
          <Eye size={16} strokeWidth={1.75} aria-hidden />
        )}
      </button>
    </div>
    {error ? (
      <p id={`${id}-error`} className="mt-1.5 text-[0.75rem] text-red-600" role="alert">
        {error}
      </p>
    ) : null}
  </div>
);
