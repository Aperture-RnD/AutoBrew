/** References: every library, API, tool and AI tool used (requirement §11). */
import { PageTitle } from "../components/ui";
import { REFERENCES } from "../content/references";

export function ReferencesPage() {
  return (
    <div className="stack">
      <div>
        <PageTitle title="References">References</PageTitle>
        <p className="muted">
          Third-party libraries, services, tools and AI assistance used to build AutoBrew.
        </p>
      </div>
      {REFERENCES.map((g, i) => (
        <section key={g.title} className="card" aria-labelledby={`ref-${i}`}>
          <h2 id={`ref-${i}`}>{g.title}</h2>
          <ul>
            {g.items.map((r) => (
              <li key={r.name}>
                {r.url ? (
                  <a href={r.url} rel="noopener noreferrer" target="_blank">
                    {r.name}
                    <span className="visually-hidden"> (opens in a new tab)</span>
                  </a>
                ) : (
                  <strong>{r.name}</strong>
                )}
                : {r.use}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
