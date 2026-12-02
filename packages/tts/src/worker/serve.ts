import type { SynthEngine } from '../engine';
import type { FromWorker, ToWorker } from './protocol';

/** Minimalny wspólny kawałek `Worker`/`MessagePort`/`DedicatedWorkerGlobalScope` (testy używają MessageChannel). */
export interface PortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
  removeEventListener?(type: 'message', listener: (e: MessageEvent) => void): void;
  start?(): void;
}

/** Strona workera: obsługuje wiadomości RPC i woła silnik. Jedno zadanie naraz po stronie silnika. */
export function serveEngine(port: PortLike, engine: SynthEngine): void {
  const send = (m: FromWorker, transfer: Transferable[] = []) => port.postMessage(m, transfer);
  port.addEventListener('message', (e: MessageEvent) => {
    const msg = e.data as ToWorker;
    void (async () => {
      try {
        if (msg.type === 'init') {
          const info = await engine.init(msg.cfg, (progress) =>
            send({ type: 'progress', progress }),
          );
          send({ id: msg.id, type: 'init-ok', info });
        } else if (msg.type === 'synth') {
          const result = await engine.synth(msg.req);
          send({ id: msg.id, type: 'synth-ok', result }, [result.pcm.buffer]);
        } else if (msg.type === 'dispose') {
          await engine.dispose();
          send({ id: msg.id, type: 'dispose-ok' });
        }
      } catch (err) {
        send({
          id: (msg as { id: number }).id,
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  });
  port.start?.();
}
