/**
 * Input limits shared by server validation (`server/engine.ts`, `server/index.ts`)
 * and the interface's form controls (`src/main.ts`), so a value the form accepts
 * is never rejected by the server for its size.
 *
 * Character limits count UTF-16 code units, matching `String#length` and the
 * HTML `maxlength` attribute.
 */
export const LIMITS = {
  missionChars: 4000,
  companyNameChars: 80,
  repoPathChars: 4096,
  answerChars: 4000,
  taskTitleChars: 160,
  taskDescriptionChars: 8000,
  messageChars: 8000,
  agentNameChars: 80,
  agentRoleChars: 1000,
  /** Applies both as characters and as UTF-8 bytes. */
  previewHtmlBytes: 64 * 1024,
  idChars: 200,
  dependencies: 100,
  agents: 100,
  cycleSecondsMin: 10,
  cycleSecondsMax: 86_400,
  requestBodyBytes: 256 * 1024,
} as const;
