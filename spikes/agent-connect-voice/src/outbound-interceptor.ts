// Replaces globalThis.fetch inside the Worker so that no SDK request leaves
// the process. Every call is recorded and answered by a fake responder.
// The SDK's axios fetch adapter and the Segment client both look up the
// global fetch at call time, so a replacement installed at module load
// covers them.

export type OutboundCall = {
  method: string;
  host: string;
  path: string;
  requestBody: string | null;
};

export type FakeResponder = (request: Request) => Response | Promise<Response>;

const recordedOutboundCalls: OutboundCall[] = [];

export const installOutboundInterceptor = (respond: FakeResponder): void => {
  const interceptingFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const requestBody = request.body === null ? null : await request.clone().text();
    recordedOutboundCalls.push({
      method: request.method,
      host: url.host,
      path: url.pathname,
      requestBody,
    });
    return respond(request);
  };
  globalThis.fetch = interceptingFetch as typeof globalThis.fetch;
};

export const countOutboundCalls = (): number => recordedOutboundCalls.length;

export const listOutboundCalls = (startIndex = 0): OutboundCall[] =>
  recordedOutboundCalls.slice(startIndex);
