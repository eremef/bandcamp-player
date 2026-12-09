export const DISCOVERY_PREVIEW_CAPABILITY = 'discovery-preview-pause-v1';
export const DISCOVERY_PREVIEW_TIMEOUT_MS = 3_000;

export type DiscoveryPreviewOutcome = 'paused' | 'already-idle' | 'changed' | 'unconfirmed';
export type DiscoveryPreviewObservationTransition = 'inactive' | 'boundary' | 'qualifying';

export interface DiscoveryPreviewObservation {
    visitId: string;
    documentGeneration: number;
    mediaId: string;
    playing: boolean;
    muted: boolean;
    paused: boolean;
    ended: boolean;
    position: number;
}

export function getDiscoveryPreviewEpisodeKey(observation: DiscoveryPreviewObservation): string {
    return `${observation.visitId}:${observation.documentGeneration}:${observation.mediaId}`;
}

export function classifyDiscoveryPreviewObservation(value: unknown): DiscoveryPreviewObservationTransition {
    if (!value || typeof value !== 'object') return 'inactive';
    const observation = value as Partial<DiscoveryPreviewObservation>;
    if (typeof observation.visitId !== 'string' || observation.visitId.length === 0 ||
        !Number.isInteger(observation.documentGeneration) || (observation.documentGeneration as number) < 0 ||
        typeof observation.mediaId !== 'string' || observation.mediaId.length === 0 ||
        typeof observation.playing !== 'boolean' || typeof observation.muted !== 'boolean' ||
        typeof observation.paused !== 'boolean' || typeof observation.ended !== 'boolean' ||
        typeof observation.position !== 'number' || !Number.isFinite(observation.position) || observation.position < 0) return 'inactive';
    if (observation.ended || observation.paused) return 'boundary';
    if (observation.playing && !observation.muted) return 'qualifying';
    return 'inactive';
}

export interface DiscoveryPreviewPrepareRequest {
    requestId: string;
    expectedTrackId: string;
    expectedRevision: number;
}

export interface DiscoveryPreviewGrant {
    requestId: string;
    grantId: string;
}

export interface DiscoveryPreviewCommitRequest extends DiscoveryPreviewGrant {
    remainingMs: number;
}

export interface DiscoveryPreviewReply {
    requestId: string;
    outcome: DiscoveryPreviewOutcome;
}
