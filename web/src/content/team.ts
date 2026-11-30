/**
 * Team members and their contributions (requirement §6/§12: identify every member and the
 * specific parts they built). Percentages per component are in the final documentation.
 */
export interface TeamMember {
  readonly name: string;
  readonly role: string;
  readonly contributions: readonly string[];
}

export const TEAM: readonly TeamMember[] = [
  {
    name: "Will Bender",
    role: "Architecture, AWS, Web Server",
    contributions: ["System architecture", "AWS backend and APIs", "Web server and web app"],
  },
  {
    name: "Cayden Hearne",
    role: "Electronics & Mechanical Engineering",
    contributions: ["Electronics", "Mechanical engineering"],
  },
  {
    name: "Daniel Hoffmeister",
    role: "Electronics & AWS",
    contributions: ["Electronics", "AWS"],
  },
];

/** True while the list above still contains placeholders (shown as a notice on the page). */
export const TEAM_IS_PLACEHOLDER = TEAM.some((m) => m.name.includes("to be added"));
