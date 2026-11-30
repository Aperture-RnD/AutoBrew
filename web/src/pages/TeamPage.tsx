/** Team: each member and what they built (requirement §12). */
import { PageTitle } from "../components/ui";
import { TEAM, TEAM_IS_PLACEHOLDER } from "../content/team";

export function TeamPage() {
  return (
    <div className="stack">
      <div>
        <PageTitle title="Team">The team</PageTitle>
        <p className="muted">
          AutoBrew is built for the ECE 513 “Make It Smart: Sense, Connect, Control” project.
        </p>
      </div>
      {TEAM_IS_PLACEHOLDER ? (
        <p className="callout callout--info small">
          Member names and contributions are being finalised.
        </p>
      ) : null}
      <ul className="card-grid">
        {TEAM.map((m) => (
          <li key={m.name} className="card">
            <h2>{m.name}</h2>
            <p className="muted">{m.role}</p>
            <ul>
              {m.contributions.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}
