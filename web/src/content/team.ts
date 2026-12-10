/**
 * Team members and their contributions (requirement §6/§12: identify every member and the
 * specific parts they built). The same percentages are in the final report's contribution
 * table; each component adds up to 100%.
 */
export interface TeamMember {
  readonly name: string;
  readonly role: string;
  readonly contributions: readonly string[];
}

/** Project components in the order the report's contribution table uses. */
export const COMPONENTS = [
  "Hardware",
  "Firmware",
  "AWS and cloud backend",
  "Web page and web app",
  "Documentation",
  "Demo videos",
] as const;

/**
 * Each member's share of each component, in COMPONENTS order. Documentation and videos
 * were split evenly, so they are a third each (shown as 33⅓%).
 */
export const CONTRIBUTION_SHARES: Readonly<Record<string, readonly number[]>> = {
  "Will Bender": [15, 50, 80, 80, 100 / 3, 100 / 3],
  "Cayden Hearne": [15, 0, 10, 10, 100 / 3, 100 / 3],
  "Daniel Hoffmeister": [70, 50, 10, 10, 100 / 3, 100 / 3],
};

/** Formats a share for display: whole numbers as-is, a third as "33⅓". */
export function formatShare(share: number): string {
  return Number.isInteger(share) ? `${String(share)}%` : `${String(Math.floor(share))}⅓%`;
}

export const TEAM: readonly TeamMember[] = [
  {
    name: "Will Bender",
    role: "System architecture, AWS, web app",
    contributions: [
      "System architecture and design",
      "AWS backend: IoT Core, Lambda APIs, DynamoDB, Cognito and CloudFront",
      "Web page and web app",
      "Node and gateway firmware, shared with Daniel",
      "Documentation and demo videos",
    ],
  },
  {
    name: "Cayden Hearne",
    role: "Electronics and mechanical engineering",
    contributions: [
      "Electronics and mechanical engineering",
      "Hardware, AWS backend and web app support",
      "Documentation and demo videos",
    ],
  },
  {
    name: "Daniel Hoffmeister",
    role: "Electronics, hardware and firmware",
    contributions: [
      "Hardware: sensor nodes and gateway",
      "Node and gateway firmware, shared with Will",
      "AWS backend and web app support",
      "Documentation and demo videos",
    ],
  },
];

/** True while the list above still contains placeholders (shown as a notice on the page). */
export const TEAM_IS_PLACEHOLDER = TEAM.some((m) => m.name.includes("to be added"));
