import { describe, expect, it } from 'vitest';
import { classifyDiscoveryPreviewObservation, getDiscoveryPreviewEpisodeKey } from './discovery-preview';

const observation = {
    visitId: 'visit-1',
    documentGeneration: 4,
    mediaId: 'media-1',
    playing: true,
    muted: false,
    paused: false,
    ended: false,
    position: 1.25,
};

describe('Discovery preview episode transitions', () => {
    it('qualifies only active unmuted media with a valid scoped identity and position', () => {
        expect(classifyDiscoveryPreviewObservation(observation)).toBe('qualifying');
        expect(classifyDiscoveryPreviewObservation({ ...observation, muted: true })).toBe('inactive');
        expect(classifyDiscoveryPreviewObservation({ ...observation, playing: false })).toBe('inactive');
        expect(classifyDiscoveryPreviewObservation({ ...observation, ended: true })).toBe('boundary');
        expect(classifyDiscoveryPreviewObservation({ ...observation, paused: true })).toBe('boundary');
        expect(classifyDiscoveryPreviewObservation({ ...observation, position: Number.NaN })).toBe('inactive');
        expect(classifyDiscoveryPreviewObservation({ ...observation, visitId: '' })).toBe('inactive');
    });

    it('scopes an episode key to its visit, document generation, and media identity', () => {
        expect(getDiscoveryPreviewEpisodeKey(observation)).toBe('visit-1:4:media-1');
        expect(getDiscoveryPreviewEpisodeKey({ ...observation, documentGeneration: 5 })).not.toBe(getDiscoveryPreviewEpisodeKey(observation));
        expect(getDiscoveryPreviewEpisodeKey({ ...observation, mediaId: 'media-2' })).not.toBe(getDiscoveryPreviewEpisodeKey(observation));
    });
});
