/**
 * Team contribution table: each member's share of each project component (requirement
 * §6/§12, report §7). Shared by the Home and Team pages; every row adds up to 100%.
 */
import { COMPONENTS, CONTRIBUTION_SHARES, formatShare, TEAM } from "../content/team";

/** The table, inside a keyboard-scrollable wrapper for narrow screens. */
export function ContributionTable({ labelId }: { labelId: string }) {
  return (
    // Focusable so keyboard users can scroll the table on narrow screens (axe rule).
    <div className="table-wrap" tabIndex={0} role="region" aria-labelledby={labelId}>
      <table className="contrib">
        <thead>
          <tr>
            <th scope="col">Component</th>
            {TEAM.map((m) => (
              <th key={m.name} scope="col">
                {/* Surname hidden on phones so the whole table fits without scrolling. */}
                {m.name.split(" ")[0]}
                <span className="contrib__surname"> {m.name.split(" ").slice(1).join(" ")}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {COMPONENTS.map((c, i) => (
            <tr key={c}>
              <th scope="row">{c}</th>
              {TEAM.map((m) => (
                <td key={m.name} className="num">
                  {formatShare(CONTRIBUTION_SHARES[m.name]?.[i] ?? 0)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
