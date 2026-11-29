/** Un EventSource réduit à ce dont le client a besoin (permet de le remplacer par un faux dans les tests). */
export interface LiveSource {
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  close(): void;
}

export interface LiveOptions {
  createSource: () => LiveSource;
  onOpen: () => void;
  onError: () => void;
  onMessage: (data: string) => void;
  /** Minuterie injectée : setTimeout en production, un faux en test. */
  setTimer?: (callback: () => void, ms: number) => unknown;
  retryMs?: number;
}

/** Valeur de EventSource.CLOSED : la connexion est abandonnée et le navigateur ne la rouvrira pas. */
const SOURCE_CLOSED = 2;
const DEFAULT_RETRY_MS = 2000;

/**
 * Ouvre le flux en direct et le rouvre à la main quand le navigateur y renonce.
 * Une réponse non 200 (le serveur est encore en démarrage) ferme la source pour de bon ;
 * une erreur en CONNECTING reste à la charge du navigateur, qui réessaie seul.
 */
export function openLiveStream(options: LiveOptions): void {
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  let current: LiveSource | null = null;
  let retryPending = false;

  const open = (): void => {
    const source = options.createSource();
    current = source;
    // Une source remplacée peut encore émettre un dernier événement : on l'ignore.
    source.onopen = () => {
      if (source === current) options.onOpen();
    };
    source.onmessage = (message) => {
      if (source === current) options.onMessage(message.data);
    };
    source.onerror = () => {
      if (source !== current) return;
      options.onError();
      if (source.readyState !== SOURCE_CLOSED || retryPending) return;
      retryPending = true;
      source.onopen = source.onerror = source.onmessage = null;
      source.close();
      setTimer(() => {
        retryPending = false;
        open();
      }, retryMs);
    };
  };

  open();
}
