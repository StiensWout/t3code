import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { captainDisplayName } from "@t3tools/client-runtime/state/captain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CaptainName, CaptainPersona } from "@t3tools/contracts/orchestrationV2";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { T, useGT, useMessages } from "gt-react";
import { ShipWheelIcon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import { randomUUID } from "../lib/utils";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { DialogWindow } from "./DialogWindow";
import { ThreadGroupIcon } from "./ProjectFavicon";
import {
  initialProjectIconDraft,
  ProjectIconPicker,
  projectIconFromDraft,
} from "./settings/ProjectIconPickerDialog";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { toastManager } from "./ui/toast";

const PERSONA_MAX_LENGTH = 280;

type Captain = EnvironmentThreadShell;

const useRequest = create<{ request: { thread: Captain; key: string } | null }>(() => ({
  request: null,
}));

/** Opens the editor for a captain's display name, icon, and persona. */
export function openCaptainIdentityDialog(thread: Captain) {
  useRequest.setState({ request: { thread, key: randomUUID() } });
}

export function CaptainIdentityDialogHost() {
  const request = useRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <CaptainIdentityDialog thread={request.thread} close={close} />
    </DialogWindow>
  );
}

function CaptainIdentityDialog({ thread, close }: { thread: Captain; close: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const setCaptainIdentity = useOrchestrationCommand(threadEnvironment.setCaptainIdentity, {
    reportFailure: false,
  });
  const captain = thread.captain;
  const [name, setName] = useState(captain?.name ?? "");
  const [persona, setPersona] = useState(captain?.persona ?? "");
  // undefined: no custom icon; null: the draft is not a valid icon yet.
  const [icon, setIcon] = useState<ProjectIconOverride | null | undefined>(captain?.icon);
  const [draft, setDraft] = useState(() => initialProjectIconDraft(captain?.icon, thread.title));
  const [busy, setBusy] = useState(false);
  const previewName = name.trim() || thread.title;

  const submit = async () => {
    if (busy || icon === null) return;
    setBusy(true);
    const result = await setCaptainIdentity({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        name: (name.trim() || null) as CaptainName | null,
        icon: icon ?? null,
        persona: (persona.trim() || null) as CaptainPersona | null,
      },
    });
    if (result._tag !== "Failure") {
      close();
      return;
    }
    setBusy(false);
    toastManager.add({
      type: "error",
      title: gt`Could not update the captain`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:w-[34rem]">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ShipWheelIcon className="size-4" />
                <T>Captain identity</T>
              </span>
            </DialogTitle>
            <DialogDescription>
              <T>Give this captain a name, icon, and persona. It shows on its card and header.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="captain-name">
                  <T>Name</T>
                </Label>
                <Input
                  id="captain-name"
                  autoFocus
                  value={name}
                  maxLength={80}
                  autoComplete="off"
                  placeholder={thread.title}
                  onChange={(event) => setName(event.currentTarget.value)}
                />
              </div>
              <ProjectIconPicker
                draft={draft}
                savedIcon={icon?.kind === "lucide" ? icon.name : null}
                onDraftChange={(next) => {
                  setDraft(next);
                  setIcon(projectIconFromDraft(next));
                }}
                preview={
                  <div className="space-y-1.5">
                    <div className="flex h-6 items-center justify-between">
                      <Label render={<div />}>
                        <T>Preview</T>
                      </Label>
                      {icon !== undefined ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost-destructive"
                          onClick={() => setIcon(undefined)}
                        >
                          <T>Remove icon</T>
                        </Button>
                      ) : null}
                    </div>
                    <div
                      aria-hidden
                      className="flex h-9 items-center gap-2 rounded-lg border border-border/60 px-2 text-sm font-medium"
                    >
                      {icon ? <ThreadGroupIcon icon={icon} className="size-4 shrink-0" /> : null}
                      <span className="min-w-0 flex-1 truncate" dir={textDirection(previewName)}>
                        {previewName}
                      </span>
                    </div>
                  </div>
                }
              />
              <div className="space-y-1.5">
                <Label htmlFor="captain-persona">
                  <T>Persona</T>
                </Label>
                <Textarea
                  id="captain-persona"
                  value={persona}
                  maxLength={PERSONA_MAX_LENGTH}
                  rows={3}
                  placeholder={gt`A short blurb describing how this captain works.`}
                  onChange={(event) => setPersona(event.currentTarget.value)}
                />
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || icon === null}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** The captain's name for other surfaces, falling back to the thread title. */
export { captainDisplayName };
