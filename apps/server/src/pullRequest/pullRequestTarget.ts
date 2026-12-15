import type { OrchestrationProjectShell, SourceControlProviderKind } from "@t3tools/contracts";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import { pullRequestSyncKey } from "./pullRequestSyncKey.ts";

export interface PullRequestTarget {
  readonly url?: string | undefined;
  readonly repository?: string | undefined;
  readonly number?: number | undefined;
  readonly host?: string | undefined;
}

export class PullRequestUrlInvalidError extends Schema.TaggedError<PullRequestUrlInvalidError>()(
  "PullRequestUrlInvalidError",
  {},
) {
  override get message(): string {
    return "This is not a recognised pull request URL. For other HTTP(S) URLs, also pass repository and number.";
  }
}

export class PullRequestTargetIncompleteError extends Schema.TaggedError<PullRequestTargetIncompleteError>()(
  "PullRequestTargetIncompleteError",
  {},
) {
  override get message(): string {
    return "Pass either url, or both repository and number.";
  }
}

export class PullRequestHostRequiredError extends Schema.TaggedError<PullRequestHostRequiredError>()(
  "PullRequestHostRequiredError",
  {},
) {
  override get message(): string {
    return "This thread's project has no recognised remote. Pass host or url.";
  }
}

export class PullRequestUrlUnavailableError extends Schema.TaggedError<PullRequestUrlUnavailableError>()(
  "PullRequestUrlUnavailableError",
  {},
) {
  override get message(): string {
    return "This thread's project is on a host with no known pull request URL shape. Pass url.";
  }
}

export class PullRequestRepositoryInvalidError extends Schema.TaggedError<PullRequestRepositoryInvalidError>()(
  "PullRequestRepositoryInvalidError",
  {},
) {
  override get message(): string {
    return "Pass repository as owner/repo, without the host.";
  }
}

export type PullRequestTargetError =
  | PullRequestUrlInvalidError
  | PullRequestTargetIncompleteError
  | PullRequestHostRequiredError
  | PullRequestUrlUnavailableError
  | PullRequestRepositoryInvalidError;

export interface ResolvedTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export interface ResolvedRepositoryTarget {
  readonly host: string;
  readonly repository: string;
  readonly kind: SourceControlProviderKind;
}

const CONTROL_OR_URL_META = /[\u0000-\u001f\u007f?#\\:]/u;
const SIMPLE_SEGMENT = /^[\w.-]+$/u;
const TANSTACK_OWNER_SEGMENT = /^@?[\w.-]+$/u;

export function isValidRepositoryPathForKind(
  kind: SourceControlProviderKind,
  repository: string,
  host?: string,
): boolean {
  if (repository.length === 0 || CONTROL_OR_URL_META.test(repository)) return false;
  if (kind !== "azure-devops" && /\s/u.test(repository)) return false;
  if (repository.startsWith("/") || repository.endsWith("/")) return false;
  const segments = repository.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return false;
  }
  if (segments[0]!.startsWith("-")) return false;

  switch (kind) {
    case "github":
    case "bitbucket":
    case "forgejo":
    case "cursor-origin":
      return segments.length === 2 && segments.every((segment) => SIMPLE_SEGMENT.test(segment));
    case "tanstack-source":
      return (
        segments.length === 2 &&
        TANSTACK_OWNER_SEGMENT.test(segments[0]!) &&
        segments[0] !== "@." &&
        segments[0] !== "@.." &&
        SIMPLE_SEGMENT.test(segments[1]!)
      );
    case "gitcafe":
      return segments.length === 2;
    case "gitlab": {
      if (segments.length < 2) return false;
      const first = segments[0]!.toLowerCase();
      if (
        segments.length >= 3 &&
        ((host !== undefined && first === host.toLowerCase()) ||
          sourceControlDefinitions.findByPublicHost(first) !== undefined)
      ) {
        return false;
      }
      return true;
    }
    case "azure-devops":
      return (
        segments.length >= 4 &&
        segments.at(-2) === "_git" &&
        segments.every((segment) => segment.trim() === segment && !/[\r\n]/u.test(segment))
      );
    default:
      return false;
  }
}

function projectHostAndProvider(project: OrchestrationProjectShell | undefined): {
  readonly host: string | null;
  readonly kind: SourceControlProviderKind | null;
} {
  const identity = project?.repositoryIdentity;
  const kind = identity?.provider ?? null;
  if (!identity || kind === null) return { host: null, kind: null };
  return {
    host: sourceControlDefinitions.changeRequestHost(identity, kind),
    kind,
  };
}

// A known forge's change request URLs all parse, so anything else on its host is not one.
function hasKnownForge(host: string, project: OrchestrationProjectShell | undefined): boolean {
  if (sourceControlDefinitions.recognizeRemote(`https://${host}`)?.kind !== "unknown") return true;
  const projectHost = projectHostAndProvider(project);
  return projectHost.kind !== "unknown" && projectHost.host?.toLowerCase() === host;
}

/**
 * Resolves and validates a `repository` selector (`owner/repo`, without host) against the
 * project's host and forge definition, matching `pull_request_read`'s convention.
 */
export const resolveRepositoryTarget = Effect.fn("PullRequestsToolkit.resolveRepositoryTarget")(
  function* (inputRepository: string, project: OrchestrationProjectShell | undefined) {
    const trimmed = inputRepository.trim();
    const own =
      project?.repositoryIdentity == null || trimmed.includes("/")
        ? null
        : pullRequestSyncKey(
            {
              projectId: project.id,
              repository: trimmed,
              number: 1,
            },
            project.repositoryIdentity,
          );
    const projectHost = projectHostAndProvider(project);
    const host = (own?.host ?? projectHost.host)?.toLowerCase();
    if (host === undefined) {
      return yield* new PullRequestHostRequiredError({});
    }
    const repository = (own?.repository ?? trimmed).toLowerCase();
    const recognizedKind = sourceControlDefinitions.recognizeRemote(`https://${host}`)?.kind;
    const kind =
      sourceControlDefinitions.findByPublicHost(host)?.kind ??
      (recognizedKind === "gitcafe" ? recognizedKind : projectHost.kind);
    const definition = kind === null ? null : sourceControlDefinitions.get(kind);
    if (definition === null || definition.kind === "unknown") {
      return yield* new PullRequestUrlUnavailableError({});
    }
    if (!isValidRepositoryPathForKind(definition.kind, repository, host)) {
      return yield* new PullRequestRepositoryInvalidError({});
    }
    const url = definition.changeRequestUrl({
      host,
      repository,
      number: 1,
      remoteUrl: project?.repositoryIdentity?.locator.remoteUrl,
    });
    if (url === null) {
      return yield* new PullRequestRepositoryInvalidError({});
    }
    return { host, repository, kind: definition.kind } satisfies ResolvedRepositoryTarget;
  },
);

export const resolveTarget = Effect.fn("PullRequestsToolkit.resolveTarget")(function* (
  input: PullRequestTarget,
  project: OrchestrationProjectShell | undefined,
) {
  if (input.url !== undefined) {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(input.url)?.link;
    if (parsed === undefined) {
      const url = URL.parse(input.url);
      if (
        url === null ||
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        hasKnownForge(url.host.toLowerCase(), project) ||
        input.repository === undefined ||
        input.number === undefined
      ) {
        return yield* new PullRequestUrlInvalidError({});
      }
      return {
        ...normalizeThreadPullRequestKey({
          host: url.host,
          repository: input.repository,
          number: input.number,
        }),
        url: input.url,
      } satisfies ResolvedTarget;
    }
    return {
      ...normalizeThreadPullRequestKey(parsed),
      url: canonicalizeGitCafePullRequestUrl(input.url),
    } satisfies ResolvedTarget;
  }
  // A bare number names a PR in the project's own repository.
  const inputRepository =
    input.repository ??
    (project?.repositoryIdentity != null
      ? (sourceControlDefinitions.repositorySelector(project.repositoryIdentity) ?? undefined)
      : undefined);
  if (inputRepository === undefined || input.number === undefined) {
    return yield* new PullRequestTargetIncompleteError({});
  }
  // Azure DevOps tools name the project's repository by its bare name, which no URL can be built
  // from, so it is read as the project's full repository path.
  const own =
    project?.repositoryIdentity == null || inputRepository.includes("/")
      ? null
      : pullRequestSyncKey(
          {
            projectId: project.id,
            host: input.host,
            repository: inputRepository,
            number: input.number,
          },
          project.repositoryIdentity,
        );
  const projectHost = projectHostAndProvider(project);
  const host = (own?.host ?? input.host ?? projectHost.host)?.toLowerCase();
  if (host === undefined) {
    return yield* new PullRequestHostRequiredError({});
  }
  const repository = (own?.repository ?? inputRepository).toLowerCase();
  // Without a URL, a public forge host says what shape its change request URLs take;
  // any other host is taken to run the project's own forge.
  const recognizedKind = sourceControlDefinitions.recognizeRemote(`https://${host}`)?.kind;
  const kind =
    sourceControlDefinitions.findByPublicHost(host)?.kind ??
    (recognizedKind === "gitcafe" ? recognizedKind : projectHost.kind);
  const definition = kind === null ? null : sourceControlDefinitions.get(kind);
  const url =
    definition?.changeRequestUrl({
      host,
      repository,
      number: input.number,
      remoteUrl: project?.repositoryIdentity?.locator.remoteUrl,
    }) ?? null;
  if (url === null) {
    // A known forge returns no URL when the repository is not in its shape.
    return yield* definition === null || definition.kind === "unknown"
      ? new PullRequestUrlUnavailableError({})
      : new PullRequestRepositoryInvalidError({});
  }
  return {
    ...normalizeThreadPullRequestKey({ host, repository, number: input.number, url }),
    url: canonicalizeGitCafePullRequestUrl(url),
  } satisfies ResolvedTarget;
});
