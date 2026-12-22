import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

export interface PinnedWebSocketModuleType {
    connect(url: string, caFingerprint: string | null, attemptId: number, networkId: string | null, recovery: boolean): Promise<boolean>;
    send(data: string, attemptId: number): boolean;
    close(attemptId: number): void;
    addListener(eventName: 'onOpen', listener: (event: { attemptId: number }) => void): EventSubscription;
    addListener(eventName: 'onMessage', listener: (event: { attemptId: number; data: string }) => void): EventSubscription;
    addListener(eventName: 'onClose', listener: (event: { attemptId: number; code: number; reason: string }) => void): EventSubscription;
    addListener(eventName: 'onError', listener: (event: { attemptId: number; message: string; kind?: 'trust-mismatch' | 'trust-failure' | 'transport' }) => void): EventSubscription;
}

export const PinnedWebSocket = requireOptionalNativeModule<PinnedWebSocketModuleType>('PinnedWebSocket');
export const pinnedWebSocketEmitter = PinnedWebSocket;
