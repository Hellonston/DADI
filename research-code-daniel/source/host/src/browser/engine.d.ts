export type BrowserIdentity = { userId: string; workerId: string; runId: string };
export type BrowserLease = { sessionId: string; generation: number; viewerId?: string };
export type BrowserCommand =
  | { type: 'navigate'; url: string }
  | { type: 'inspect' | 'screenshot' | 'frame' }
  | { type: 'pointer'; x: number; y: number }
  | { type: 'text'; text: string }
  | { type: 'click' | 'download'; selector: string }
  | { type: 'type'; selector: string; text: string }
  | { type: 'key'; key: string }
  | { type: 'scroll'; x: number; y: number };
export type BrowserArtifact = { artifactId: string; mediaType: string; name?: string; size: number };
export type BrowserObservation = {
  state: 'idle' | 'watching' | 'controlling'; owner: 'agent' | 'human' | null;
  sessionId: string | null; runId: string | null; data: string | null;
  mediaType: 'image/jpeg'; width: number; height: number; url: string; title: string;
  activity: { type: string; actor: 'agent' | 'human'; status: 'running' | 'completed' | 'failed'; startedAt: number; finishedAt?: number } | null;
};
export type BrowserResult = Record<string, never> | { url: string; title: string; text?: string } | { data: string; mediaType: string; width: number; height: number; url: string; title: string } | BrowserArtifact;
export class BrowserEngine {
  constructor(options: { root: string; authorize: (request: BrowserIdentity & { action: string }) => boolean | Promise<boolean> });
  open(identity: BrowserIdentity): Promise<BrowserLease>;
  execute(identity: BrowserIdentity, lease: BrowserLease, command: BrowserCommand): Promise<BrowserResult>;
  resume(identity: BrowserIdentity, sessionId: string): Promise<BrowserLease>;
  take(identity: BrowserIdentity, sessionId: string, viewerId: string): Promise<BrowserLease>;
  release(identity: BrowserIdentity, sessionId: string, viewerId: string): Promise<BrowserLease>;
  artifact(identity: BrowserIdentity, sessionId: string, artifactId: string): Promise<{ bytes: Buffer; mediaType: string; name?: string }>;
  closeSession(identity: BrowserIdentity, sessionId: string): Promise<void>;
  observe(userId: string, workerId: string): Promise<BrowserObservation>;
  close(): Promise<void>;
}
