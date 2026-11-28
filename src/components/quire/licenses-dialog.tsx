import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { appUrl } from "@/lib/app-url";

/** Hide the machine-readable manifest. The installed file keeps it. */
function noticesForDisplay(text: string) {
  const start = text.lastIndexOf("<!-- quill-notices-manifest");
  if (start < 0) return text;
  return `${text.slice(0, start).trimEnd()}\n`;
}

export function LicensesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setText("");
    setFailed(false);
    fetch(appUrl("/THIRD_PARTY_NOTICES.txt"), { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(String(response.status));
        return response.text();
      })
      .then((body) => {
        if (!controller.signal.aborted) setText(noticesForDisplay(body));
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setFailed(true);
      });
    return () => controller.abort();
  }, [open]);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="q-overlay" />
        <Dialog.Content className="q-dialog q-licenses">
          <Dialog.Title asChild>
            <h2>Third-party notices</h2>
          </Dialog.Title>
          <Dialog.Description>
            Software included with Quill, under each component's own license. Quill's own code is
            separate.
          </Dialog.Description>
          <div className="q-licenses-body" tabIndex={0}>
            {failed ? (
              <p>Quill couldn't load the third-party notices.</p>
            ) : text ? (
              <pre>{text}</pre>
            ) : (
              <p>Loading notices…</p>
            )}
          </div>
          <div className="q-dialog-actions">
            <Dialog.Close asChild>
              <button type="button" className="q-btn primary">
                Close
              </button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
