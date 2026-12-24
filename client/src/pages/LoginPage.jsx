import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { loginSchema } from '@mirro/shared/schemas';
import AuthLayout from '../components/AuthLayout.jsx';
import Button from '../components/ui/Button.jsx';
import { FormError, PasswordField, TextField } from '../components/ui/Field.jsx';
import { login } from '../lib/api.js';
import { safeReturnTo } from '../lib/format.js';

export default function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const returnTo = safeReturnTo(params.get('returnTo'));
  const [form, setForm] = useState({ email: '', password: '' });
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  const set = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }));

  async function onSubmit(e) {
    e.preventDefault();
    setFormError('');
    const parsed = loginSchema.safeParse(form);
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [i.path[0], i.message])));
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await login(parsed.data);
      navigate(returnTo ?? '/', { replace: true });
    } catch (err) {
      setErrors(err.fieldErrors ?? {});
      setFormError(err.message);
      setBusy(false);
    }
  }

  const registerLink = `/register${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ''}`;
  return (
    <AuthLayout
      title="Welcome back"
      subtitle={returnTo?.startsWith('/join/') ? 'Sign in to accept your invitation.' : 'Sign in to your Mirro workspace.'}
      footer={
        <>
          New to Mirro?{' '}
          <Link to={registerLink} className="font-medium text-indigo-600 hover:text-indigo-700">
            Create an account
          </Link>
        </>
      }
    >
      <form onSubmit={onSubmit} noValidate className="space-y-4">
        <FormError>{formError}</FormError>
        <TextField label="Email" type="email" name="email" autoComplete="email" autoFocus value={form.email} onChange={set('email')} error={errors.email} placeholder="you@example.com" />
        <PasswordField label="Password" name="password" autoComplete="current-password" value={form.password} onChange={set('password')} error={errors.password} />
        <Button type="submit" loading={busy} className="w-full">
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
    </AuthLayout>
  );
}
