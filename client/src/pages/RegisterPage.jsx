import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { registerSchema } from '@mirro/shared/schemas';
import AuthLayout from '../components/AuthLayout.jsx';
import Button from '../components/ui/Button.jsx';
import { FormError, PasswordField, TextField } from '../components/ui/Field.jsx';
import { register } from '../lib/api.js';
import { safeReturnTo } from '../lib/format.js';

export default function RegisterPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get('returnTo'));
  const [form, setForm] = useState({ name: '', email: '', password: '', confirm: '' });
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  const set = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }));

  async function onSubmit(e) {
    e.preventDefault();
    setFormError('');
    const parsed = registerSchema.safeParse({ name: form.name, email: form.email, password: form.password });
    const found = parsed.success ? {} : Object.fromEntries(parsed.error.issues.map((i) => [i.path[0], i.message]));
    if (!found.password && form.password !== form.confirm) found.confirm = 'Passwords do not match';
    if (Object.keys(found).length) {
      setErrors(found);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await register(parsed.data);
      navigate(returnTo ?? '/', { replace: true });
    } catch (err) {
      setErrors(err.code === 'email_taken' ? { email: err.message } : err.fieldErrors ?? {});
      setFormError(err.code === 'email_taken' ? '' : err.message);
      setBusy(false);
    }
  }

  const loginLink = `/login${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ''}`;
  return (
    <AuthLayout
      title="Create your account"
      subtitle="Start collaborating on a shared canvas in a minute."
      footer={
        <>
          Already have an account?{' '}
          <Link to={loginLink} className="font-medium text-indigo-600 hover:text-indigo-700">
            Sign in
          </Link>
        </>
      }
    >
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        <FormError>{formError}</FormError>
        <TextField label="Full name" name="name" autoComplete="name" autoFocus value={form.name} onChange={set('name')} error={errors.name} />
        <TextField label="Email" type="email" name="email" autoComplete="email" value={form.email} onChange={set('email')} error={errors.email} placeholder="you@example.com" />
        <PasswordField label="Password" name="password" autoComplete="new-password" value={form.password} onChange={set('password')} error={errors.password} hint="At least 8 characters." />
        <PasswordField label="Confirm password" name="confirm" autoComplete="new-password" value={form.confirm} onChange={set('confirm')} error={errors.confirm} />
        <Button type="submit" loading={busy} className="w-full">
          {busy ? 'Creating account…' : 'Create account'}
        </Button>
      </form>
    </AuthLayout>
  );
}
