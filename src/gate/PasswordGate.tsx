import { useEffect, useState } from 'react';
import { verifyPassword, unlock } from './auth';

const MAX_ATTEMPTS = 5;
const COOLDOWN_MS = 30000;

export function PasswordGate({ onUnlocked }: { onUnlocked: () => void }) {
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(Date.now());

  const cooling = cooldownUntil > now;

  // countdown del cooldown
  useEffect(() => {
    if (cooldownUntil <= Date.now()) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [cooldownUntil]);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || cooling) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await verifyPassword(password);
      if (ok) {
        unlock(remember);
        onUnlocked();
        return;
      }
      const next = failedAttempts + 1;
      setFailedAttempts(next);
      if (next >= MAX_ATTEMPTS) {
        setCooldownUntil(Date.now() + COOLDOWN_MS);
        setFailedAttempts(0);
        setError('Troppi tentativi: attendi 30 secondi prima di riprovare.');
      } else {
        setError(`Password errata. Tentativi rimasti: ${MAX_ATTEMPTS - next}.`);
      }
      setPassword('');
    } catch {
      setError('Errore durante la verifica (serve un contesto sicuro https).');
    } finally {
      setBusy(false);
    }
  };

  const remainingSec = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));

  return (
    <div className="gate-wrap">
      <form className="gate-card" onSubmit={onSubmit}>
        <div className="gate-icon" aria-hidden="true">🔒</div>
        <h1>Area riservata</h1>
        <p className="gate-sub">
          Inserisci la password per accedere al convertitore di audiolibri.
        </p>
        <div className="gate-field">
          <input
            type={show ? 'text' : 'password'}
            className="input"
            placeholder="Password"
            value={password}
            autoFocus
            autoComplete="current-password"
            disabled={cooling}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button
            type="button"
            className="btn small ghost"
            onClick={() => setShow((s) => !s)}
            aria-label={show ? 'Nascondi password' : 'Mostra password'}
          >
            {show ? 'Nascondi' : 'Mostra'}
          </button>
        </div>
        <label className="checkbox-inline">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          Ricorda su questo dispositivo (30 giorni)
        </label>
        {error && <div className="notice error" style={{ marginTop: 10 }}>{error}</div>}
        <button className="btn primary big" type="submit" disabled={busy || cooling || !password}>
          {cooling ? `Riprova tra ${remainingSec}s` : busy ? 'Verifico…' : 'Entra'}
        </button>
        <p className="gate-foot">
          Le tue API key e i file generati restano solo in questo browser.
        </p>
      </form>
    </div>
  );
}
