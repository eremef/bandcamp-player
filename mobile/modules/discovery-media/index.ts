import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';
import type { DiscoveryPreviewObservation } from '@shared/discovery-preview';

export type { DiscoveryPreviewObservation } from '@shared/discovery-preview';

interface DiscoveryMediaModule {
    startObservation(webViewTag: number, visitId: string, documentGeneration: number): Promise<void>;
    stopObservation(webViewTag: number): Promise<void>;
    stopPreview(webViewTag: number): Promise<'stopped' | 'unconfirmed'>;
    addListener(event: 'previewObservation', listener: (event: DiscoveryPreviewObservation) => void): EventSubscription;
}

export const DiscoveryMedia = requireOptionalNativeModule<DiscoveryMediaModule>('DiscoveryMedia');
export default DiscoveryMedia;
