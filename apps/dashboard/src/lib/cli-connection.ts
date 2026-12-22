// Some browsers block HTTPS pages from fetching HTTP loopback URLs.
// Open a local tab only from a user click and require its handshake before
// minting a key. A MessagePort stays tied to the page that sent it.
export async function openCliTab(local: string, state: string) {
  const tab = window.open(`${local}/connect?state=${state}`, "_blank");
  if (!tab) throw new Error("Could not open the local CLI tab");
  const port = await new Promise<MessagePort>((resolve, reject) => {
    function ready(event: MessageEvent) {
      if (event.source !== tab || event.origin !== local || event.data !== state || !event.ports[0])
        return;
      clearTimeout(timer);
      window.removeEventListener("message", ready);
      resolve(event.ports[0]);
    }
    const timer = setTimeout(() => {
      window.removeEventListener("message", ready);
      tab.close();
      reject(new Error("No local CLI response"));
    }, 8000);
    window.addEventListener("message", ready);
  });

  return {
    send(key: string) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No receipt")), 5000);
        port.onmessage = (event) => {
          clearTimeout(timer);
          if (event.data === true) resolve();
          else reject(new Error("CLI did not acknowledge receipt"));
        };
        port.postMessage(key);
      });
    },
    close() {
      port.close();
      tab.close();
    },
  };
}
