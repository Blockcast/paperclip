import type { JoinRequest } from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";

/** What approving an agent join request would create. Shown wherever one can be approved. */
export function JoinRequestAgentSettings({
  request,
}: {
  request: Pick<JoinRequest, "requestType" | "adapterType" | "agentDefaultsPayload" | "capabilities"> & {
    runsOnServer?: boolean | null;
  };
}) {
  if (request.requestType !== "agent") return null;
  const settings = Object.entries(request.agentDefaultsPayload ?? {});
  // A missing flag (an older server) must not read as safe.
  const onServer = request.runsOnServer !== false;

  return (
    <div className="mt-3 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span>Adapter: {request.adapterType ?? "process"}</span>
        <Badge variant={onServer ? "destructive" : "outline"}>
          {onServer ? "Can run programs on the Paperclip server" : "Does not run on the Paperclip server"}
        </Badge>
      </div>
      {request.capabilities && (
        <>
          <div className="mt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Capabilities</div>
          <div className="max-h-40 overflow-auto whitespace-pre-wrap break-words" tabIndex={0} aria-label="Capabilities">
            {request.capabilities}
          </div>
        </>
      )}
      <div className="mt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        Requested settings
      </div>
      {settings.length === 0 ? (
        <div className="text-muted-foreground">None</div>
      ) : (
        <dl className="max-h-60 space-y-2 overflow-auto" tabIndex={0} aria-label="Requested settings">
          {settings.map(([key, value]) => (
            <div key={key}>
              <dt className="text-xs text-muted-foreground">{key}</dt>
              <dd className="whitespace-pre-wrap break-words font-mono text-xs">
                {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
