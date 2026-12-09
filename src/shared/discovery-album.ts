import type { Album } from './types';

export const DISCOVERY_ALBUM_CAPABILITY = 'discovery-album-details-v1';
export const DISCOVERY_ALBUM_TIMEOUT_MS = 20_000;

export type DiscoveryEligibility = 'native-playable' | 'metadata-only';
export type DiscoveryAlbumError = 'invalid-url' | 'unavailable' | 'load-failed' | 'timed-out' | 'disconnected' | 'unsupported-desktop';
export type DiscoveryAlbumActionError = DiscoveryAlbumError | 'not-eligible';
export type DiscoveryAlbumAction = 'play-album' | 'play-next' | 'queue-album';

export type DiscoveryAlbumResult =
    | { status: 'ok'; album: Album; eligibility: DiscoveryEligibility }
    | { status: 'error'; code: DiscoveryAlbumError };

export type DiscoveryAlbumActionResult =
    | { status: 'ok' }
    | { status: 'error'; code: DiscoveryAlbumActionError };

export interface DiscoveryAlbumRequest {
    requestId: string;
    albumUrl: string;
}

export interface DiscoveryAlbumActionRequest extends DiscoveryAlbumRequest {
    action: DiscoveryAlbumAction;
}

export type DiscoveryAlbumReply = { requestId: string } & DiscoveryAlbumResult;
export type DiscoveryAlbumActionReply = { requestId: string } & DiscoveryAlbumActionResult;

export function isDiscoveryAlbumAction(value: unknown): value is DiscoveryAlbumAction {
    return value === 'play-album' || value === 'play-next' || value === 'queue-album';
}
