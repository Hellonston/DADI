// Minimal HAR 1.2 types, plus the custom fields (underscore prefix, allowed by the spec) that dadi capture adds.

export interface NameValue { name: string; value: string }

export interface HarCookie {
  name: string; value: string; path?: string; domain?: string; expires?: string;
  httpOnly?: boolean; secure?: boolean; sameSite?: string;
}

export interface HarPostParam { name: string; value?: string; fileName?: string; contentType?: string }

export interface HarPostData { mimeType: string; text?: string; params?: HarPostParam[]; comment?: string }

export interface HarContent { size: number; mimeType: string; text?: string; encoding?: string; comment?: string }

export interface HarRequest {
  method: string; url: string; httpVersion: string;
  cookies: HarCookie[]; headers: NameValue[]; queryString: NameValue[];
  postData?: HarPostData; headersSize: number; bodySize: number;
}

export interface HarResponse {
  status: number; statusText: string; httpVersion: string;
  cookies: HarCookie[]; headers: NameValue[]; content: HarContent;
  redirectURL: string; headersSize: number; bodySize: number; _failureText?: string;
}

export interface HarTimings { blocked?: number; dns?: number; connect?: number; ssl?: number; send: number; wait: number; receive: number }

export interface HarEntry {
  pageref?: string; startedDateTime: string; time: number;
  request: HarRequest; response: HarResponse; cache: Record<string, never>; timings: HarTimings;
  serverIPAddress?: string; comment?: string;
  _resourceType?: string;
  _dadiPass?: string;      // pass this request belongs to: setup, pass1, pass2, error1...
  _dadiAction?: number;    // index (in actions.jsonl) of the last UI action before this request started
}

export interface HarPage { id: string; startedDateTime: string; title: string; pageTimings: { onContentLoad?: number; onLoad?: number } }

export interface Har {
  log: {
    version: string; creator: { name: string; version: string }; browser?: { name: string; version: string };
    pages: HarPage[]; entries: HarEntry[]; comment?: string;
  };
}

// One UI action, from the script injected in every page (see instrument.ts).
export interface UiAction {
  i?: number; kind: string; t: number; page?: string; pass?: string;
  el?: { tag?: string; type?: string | null; text?: string; name?: string | null; id?: string | null;
         field_label?: string | null; placeholder?: string | null; form?: string | null };
  value?: string;            // typed value (never present for password fields)
  intent?: string; message?: string; dialog?: string; filename?: string;
}

export interface Rect { x: number; y: number; w: number; h: number }

// What the page showed at one step. Kept in memory only, until the anonymizer turns it into files.
export interface RawSnapshot {
  i: number; pass: string; trigger: string; url: string; title: string; t: number;
  png?: Buffer; html?: string; dpr: number;
  texts: { t: string; r: Rect[] }[];
  inputs: { name: string; id: string; type: string; ph: string; label: string; v: string; r: Rect }[];
  opaque: Rect[];            // areas that could not be read (cross-origin frames that failed): always blacked out
}
