import { useCallback, useEffect, useState } from "react";
import Dashboard from "./Dashboard";
import { AdminPanel } from "./AdminPanel";
import { LoginForm } from "./LoginForm";
import { OperatorShell } from "./operator-shell/OperatorShell";
import { TechBackground } from "./TechBackground";
import {
  gatewayHttp,
  readAccessToken,
  writeAccessToken,
} from "../lib/apiBase";
import { asLocale, t } from "../lib/i18n";
import "./auth.css";
import "./dashboard.css";

export type AuthUser = {
  id: string;
  email: string;
  role: "operator" | "admin";
  locale: string;
  timezone: string;
};

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(() =>
    readAccessToken(),
  );
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<"dash" | "admin" | "shell">("dash");
  const [error, setError] = useState<string | null>(null);

  const refreshMe = useCallback(async () => {
    const api = gatewayHttp();
    const token = readAccessToken();
    try {
      const headers: HeadersInit = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${api}/api/auth/me`, {
        credentials: "include",
        headers,
      });
      if (!res.ok) {
        // Invalid / expired session — clear local token so we don't loop.
        if (res.status === 401) {
          writeAccessToken(null);
          setAccessToken(null);
        }
        setUser(null);
        return;
      }
      const data = (await res.json()) as { user: AuthUser };
      setUser(data.user);
      if (token) setAccessToken(token);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  useEffect(() => {
    const onHash = () => {
      if (location.hash === "#admin" && user?.role === "admin") {
        setView("admin");
      } else if (location.hash === "#shell") {
        setView("shell");
      } else if (!location.hash || location.hash === "#") {
        setView("dash");
      }
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [user]);

  const onLogin = async (login: string, password: string) => {
    setError(null);
    const api = gatewayHttp();
    try {
      const res = await fetch(`${api}/api/auth/login`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ login, password }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
        };
        if (res.status === 429) {
          setError("Слишком много попыток. Подождите минуту.");
          return;
        }
        setError(body.error ?? body.message ?? "Неверный логин или пароль");
        return;
      }
      const data = (await res.json()) as {
        user: AuthUser;
        access_token?: string;
      };
      if (data.access_token) {
        writeAccessToken(data.access_token);
        setAccessToken(data.access_token);
      }
      setUser(data.user);
      setView("dash");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setError(
        `Нет связи с gateway (${api}). Сервис мог упасть — перезапустите: bash scripts/dev-up.sh. (${detail})`,
      );
    }
  };

  const onLogout = async () => {
    const api = gatewayHttp();
    const token = readAccessToken();
    const headers: HeadersInit = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      await fetch(`${api}/api/auth/logout`, {
        method: "POST",
        credentials: "include",
        headers,
      });
    } catch {
      /* still clear local session */
    }
    writeAccessToken(null);
    setAccessToken(null);
    setUser(null);
    setView("dash");
    location.hash = "";
  };

  if (loading) {
    return (
      <div className="auth-shell">
        <TechBackground />
        <div className="auth-card">Загрузка…</div>
      </div>
    );
  }

  if (!user) {
    return <LoginForm onSubmit={onLogin} error={error} />;
  }

  if (view === "admin" && user.role === "admin") {
    return (
      <AdminPanel
        user={user}
        onBack={() => {
          location.hash = "";
          setView("dash");
        }}
        onLogout={() => void onLogout()}
      />
    );
  }

  if (view === "shell" && accessToken) {
    return (
      <OperatorShell
        accessToken={accessToken}
        onBack={() => {
          location.hash = "";
          setView("dash");
        }}
      />
    );
  }

  const locale = asLocale(user.locale);

  return (
    <div className="app-root">
      <TechBackground />
      <div className="app-nav">
        <span className="app-nav-user">{user.email}</span>
        <a
          className="link-btn"
          href="#shell"
          onClick={(e) => {
            e.preventDefault();
            location.hash = "shell";
            setView("shell");
          }}
        >
          Пульт
        </a>
        {user.role === "admin" ? (
          <a
            className="link-btn"
            href="#admin"
            onClick={(e) => {
              e.preventDefault();
              location.hash = "admin";
              setView("admin");
            }}
          >
            {t(locale, "admin")}
          </a>
        ) : null}
        <button type="button" className="link-btn" onClick={() => void onLogout()}>
          {t(locale, "logout")}
        </button>
      </div>
      <Dashboard
        userEmail={user.email}
        userRole={user.role}
        accessToken={accessToken}
        locale={locale}
      />
    </div>
  );
}
