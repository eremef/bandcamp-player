import { useStore } from '../../store/store';
import { CollectionView } from '../Collection/CollectionView';
import { AlbumDetailView } from '../Collection/AlbumDetailView';
import { PlaylistsView } from '../Playlist/PlaylistsView';
import { PlaylistDetailView } from '../Playlist/PlaylistDetailView';
import { RadioView } from '../Radio/RadioView';
import { RadioDetailView } from '../Radio/RadioDetailView';
import { ArtistsView } from '../ArtistsView';
import { CacheView } from '../Cache/CacheView';
import styles from './MainContent.module.css';
import { DiscoveryView } from '../DiscoveryView';

export function MainContent() {
    const { currentView } = useStore();

    const renderContent = () => {
        switch (currentView) {
            case 'discover':
                return <DiscoveryView />;
            case 'collection':
                return <CollectionView />;
            case 'album-detail':
                return <AlbumDetailView />;
            case 'playlists':
                return <PlaylistsView />;
            case 'playlist-detail':
                return <PlaylistDetailView />;
            case 'artists':
                return <ArtistsView />;
            case 'radio':
                return <RadioView />;
            case 'radio-detail':
                return <RadioDetailView />;
            case 'cache':
                return <CacheView />;
            default:
                return <CollectionView />;
        }
    };

    return (
        <main className={styles.main}>
            {renderContent()}
        </main>
    );
}
