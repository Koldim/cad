import { useState } from "react";
import { TechBackground } from "./TechBackground";
import "./auth.css";

export function LoginForm({
  onSubmit,
  error,
}: {
  onSubmit: (login: string, password: string) => Promise<void>;
  error: string | null;
}) {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <div className="auth-shell">
      <TechBackground />
      <form
        className="auth-card"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          void onSubmit(login, password).finally(() => setBusy(false));
        }}
      >
        <div className="auth-brand">CAD</div>
        <label>
          Логин
          <input
            type="text"
            name="username"
            autoComplete="username"
            inputMode="text"
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            required
            autoFocus
          />
        </label>
        <label>
          Пароль
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {error ? <div className="auth-error">{error}</div> : null}
        <button type="submit" disabled={busy}>
          {busy ? "…" : "Войти"}
        </button>
      </form>
    </div>
  );
}
