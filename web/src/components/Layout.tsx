/**
 * App shell: skip link, header with responsive navigation, main landmark, footer.
 * The mobile menu is a disclosure button (aria-expanded) that closes on navigation.
 */
import { Suspense, useState } from "react";
import { NavLink, Outlet, useNavigate } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { Loading } from "./ui";

/** Main navigation entries for signed-in and public visitors. */
const PUBLIC_LINKS = [
  { to: "/", label: "Home", end: true },
  { to: "/architecture", label: "Architecture" },
  { to: "/team", label: "Team" },
  { to: "/references", label: "References" },
];

/** Page chrome around every route. */
export function Layout() {
  const { status, signOut } = useAuth();
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();

  const signedIn = status === "signedIn";

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <header className="site-header">
        <div className="site-header__inner">
          <NavLink to="/" className="brand" aria-label="AutoBrew home">
            <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={28} height={28} />
            <span>AutoBrew</span>
          </NavLink>
          <button
            type="button"
            className="button button--secondary button--small nav-toggle"
            aria-expanded={open}
            aria-controls="site-nav"
            onClick={() => {
              setOpen((o) => !o);
            }}
          >
            Menu
          </button>
          <nav
            id="site-nav"
            className="site-nav"
            aria-label="Main"
            data-open={open}
            onClick={(e) => {
              // Close the mobile menu after choosing a link.
              if (e.target instanceof Element && e.target.closest("a")) setOpen(false);
            }}
          >
            <ul>
              {signedIn ? (
                <>
                  <li>
                    <NavLink to="/dashboard">Dashboard</NavLink>
                  </li>
                  <li>
                    <NavLink to="/nodes/claim">Add node</NavLink>
                  </li>
                  <li>
                    <NavLink to="/assistant">Assistant</NavLink>
                  </li>
                </>
              ) : null}
              {PUBLIC_LINKS.map((l) => (
                <li key={l.to}>
                  <NavLink to={l.to} end={l.end ?? false}>
                    {l.label}
                  </NavLink>
                </li>
              ))}
              {signedIn ? (
                <>
                  <li>
                    <NavLink to="/account">Account</NavLink>
                  </li>
                  <li>
                    <button
                      type="button"
                      className="button button--secondary button--small"
                      onClick={() => {
                        void signOut().then(() => navigate("/login", { replace: true }));
                      }}
                    >
                      Sign out
                    </button>
                  </li>
                </>
              ) : (
                <>
                  <li>
                    <NavLink to="/login">Sign in</NavLink>
                  </li>
                  <li>
                    <NavLink to="/register" className="button button--small">
                      Create account
                    </NavLink>
                  </li>
                </>
              )}
            </ul>
          </nav>
        </div>
      </header>
      <main id="main" tabIndex={-1}>
        {/* Pages are code-split (App.tsx); show a short loading line while one downloads. */}
        <Suspense fallback={<Loading label="Loading page…" />}>
          <Outlet />
        </Suspense>
      </main>
      <footer className="site-footer">
        <div className="site-footer__inner">
          <span>AutoBrew - ECE 513 “Make It Smart” project</span>
          <span>AutoBrew: Fermentation Monitor</span>
        </div>
      </footer>
    </div>
  );
}
