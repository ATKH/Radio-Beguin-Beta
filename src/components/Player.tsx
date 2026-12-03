'use client';

import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Play, Pause, ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { usePlayer } from '@/lib/PlayerContext';
import { useTheme } from '@/lib/ThemeContext';
import Hls from 'hls.js';
import AudioVisualizer from '@/components/ui/AudioVisualizer';
import { useLocale } from '@/lib/LocaleContext';
import type { PodcastEpisode } from '@/lib/podcasts';
import PlaylistMenu, { PlaylistIcon } from '@/components/PlaylistMenu';
import { getOnDemandMeta, getPlaylistName, nextEpisode, peekNext } from '@/lib/onDemandQueue';
import { playlistLabel, usePlaylistLang } from '@/lib/playlistMeta';
import { useShowLink } from '@/lib/showLink';

const DEFAULT_RADIO_STREAM_URL = 'https://stream.radiobeguin.com/listen/radio_b%C3%A9guin/radio.mp3';
const RADIO_STREAM_AAC_URL: string | null = null;
const RADIO_STREAM_HLS_URL = null;
const TRACK_INFO_URL = '/api/live-track';
const PLAYBACK_STORAGE_KEY = 'radio-beguin:playback-state';
// Épisodes SoundCloud : deux modes, choisis par la variable NEXT_PUBLIC_USE_SC_EMBED
//  - 'true'  : lecteur SoundCloud intégré, visible (l'ancien mode, sert aussi de repli)
//  - sinon   : lecteur personnalisé du site. Une iframe SoundCloud invisible fait le son et on la pilote
//              avec l'API Widget officielle (aucune clé requise, contrairement à l'ancienne route /api/sc-play).
// Variable lue à la compilation : après un changement, il faut redéployer.
const USE_SOUNDCLOUD_EMBED = process.env.NEXT_PUBLIC_USE_SC_EMBED === 'true';

// Firefox : le serveur des médias à la demande ignore les requêtes partielles (Range)
// et coupe les connexions mises en pause. Sur Firefox on ne précharge donc pas le titre
// suivant (économie de bande passante). En cas de coupure : voir recoverWithFullDownload.
const isFirefox = typeof navigator !== 'undefined' && /firefox/i.test(navigator.userAgent);

// Firefox (ordinateur uniquement) : en cas de coupure, on télécharge le fichier en entier une seule fois
// et on reprend à la même seconde depuis la mémoire. Pas sur mobile (fichiers de 70 à 180 Mo).
const useFullDownload =
  isFirefox && typeof navigator !== 'undefined' && !/android|mobile/i.test(navigator.userAgent);

async function fetchAsBlobUrl(url: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

// Hauteur du lecteur SoundCloud intégré (px) : 20 = mini lecteur d'une ligne, le plus discret.
// Il change d'aspect tout seul : titre à l'arrêt, ondes en lecture (c'est SoundCloud qui décide).
// Si le bouton est trop petit à toucher sur mobile, essaie 40 (et retire le py-[10px] du conteneur).
const SC_WIDGET_HEIGHT = 20;
// Pochette (lien vers la page de l'épisode) à côté du lecteur, au format du bouton rond de la barre
const SC_ARTWORK_SIZE = 40;
// Couleur d'accent du lecteur (bouton lecture, progression) : remplace par le violet de ton site
const SC_ACCENT_COLOR = '#a78bfa';
// Pochette cliquable à côté du lecteur : mets true pour la remettre
const SC_SHOW_ARTWORK = false;
// Titre de l'épisode écrit par le site dans la barre. Il n'apparaît que PENDANT LA LECTURE,
// quand le mini lecteur affiche ses ondes ; à l'arrêt le lecteur montre déjà le titre lui-même.
const SC_SHOW_TITLE = true;
// Le lecteur SoundCloud affiche-t-il sa propre pochette / le nom du compte (« radio béguin ») ?
// false = plus sobre (comme avant). Le titre, le logo SoundCloud et son lien restent affichés.
const SC_WIDGET_ARTWORK = false;
const SC_WIDGET_USER = false;
// Mode sombre : le mini lecteur SoundCloud reste toujours sur fond blanc (il ignore « inverse »).
// On ne le filtre plus : on le pose dans une pastille claire, il s'affiche ainsi tel que SoundCloud
// l'a conçu. Changer de thème ne doit JAMAIS modifier l'URL de l'iframe (sinon elle se recharge
// et l'épisode repart du début).
const SC_DARK_WRAPPER = 'bg-white px-4 py-[10px]';

// API officielle du lecteur SoundCloud intégré (https://w.soundcloud.com/player/api.js).
// Mode intégré : sert uniquement à savoir si le lecteur est en lecture ou en pause.
// Mode personnalisé : sert à piloter l'iframe invisible (lecture, pause, position, durée).
type ScEventData = { currentPosition?: number; relativePosition?: number };
type ScWidget = {
  bind: (event: string, callback: (data?: ScEventData) => void) => void;
  unbind: (event: string) => void;
  toggle: () => void;
  seekTo: (milliseconds: number) => void;
  getDuration: (callback: (milliseconds: number) => void) => void;
  isPaused: (callback: (paused: boolean) => void) => void;
};
declare global {
  interface Window {
    SC?: { Widget: ((iframe: HTMLIFrameElement) => ScWidget) & { Events: Record<string, string> } };
  }
}

let scApiPromise: Promise<void> | null = null;
function loadScWidgetApi(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('no window'));
  if (window.SC?.Widget) return Promise.resolve();
  if (!scApiPromise) {
    scApiPromise = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://w.soundcloud.com/player/api.js';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        scApiPromise = null;
        reject(new Error('Impossible de charger l’API du lecteur SoundCloud'));
      };
      document.head.appendChild(script);
    });
  }
  return scApiPromise;
}

// Logo SoundCloud officiel (obligatoire en lecteur personnalisé, avec un lien vers la page du morceau).
// Fichiers dans /public (le chemin commence à la racine de public : /public/x.webp -> '/x.webp').
// Logo noir pour le thème clair, logo blanc pour le thème sombre.
const SC_LOGO_LIGHT_BG = '/soundcloud-logo-black.webp';
const SC_LOGO_DARK_BG = '/soundcloud-logo-white.webp';
// Taille du logo : classes h-7 (mobile) et sm:h-9 (ordinateur) sur l'image, dans le lecteur plus bas

// Page de l'épisode sur le site
const getEpisodePageUrl = (episode: PodcastEpisode) => `/shows/${episode.id}`;

const buildLiveStreamUrl = (baseUrl: string) =>
  `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}ts=${Date.now()}`;

type ResolvedStream = {
  url: string;
  protocol: NonNullable<PodcastEpisode["streamProtocol"]>;
};

const detectProtocol = (
  url: string,
  fallback?: PodcastEpisode["streamProtocol"]
): NonNullable<PodcastEpisode["streamProtocol"]> => {
  if (url.includes('.m3u8')) return 'hls';
  return fallback === 'hls' ? 'hls' : 'progressive';
};

async function resolveStreamSource(episode: PodcastEpisode): Promise<ResolvedStream | null> {
  if (!episode?.id) return null;
  // Épisodes à la demande AzuraCast : l'URL audio est directe
  if (episode.id.startsWith('az:')) return { url: episode.audioUrl, protocol: 'progressive' };
  // Ancienne route SoundCloud (n'est plus utilisée tant que le lecteur personnalisé est actif)
  const url = `/api/sc-play/${episode.id}?ts=${Date.now()}`;
  return { url, protocol: 'progressive' };
}

const isReloadNavigation = () => {
  if (typeof window === 'undefined') return false;
  const navEntries = typeof performance.getEntriesByType === 'function'
    ? performance.getEntriesByType('navigation')
    : [];
  if (navEntries && navEntries.length > 0) {
    const entry = navEntries[0] as PerformanceNavigationTiming;
    if (entry && 'type' in entry) {
      return entry.type === 'reload';
    }
  }
  const legacyNav = (performance as Performance & { navigation?: PerformanceNavigation }).navigation;
  if (legacyNav && typeof legacyNav.type === 'number' && typeof legacyNav.TYPE_RELOAD === 'number') {
    return legacyNav.type === legacyNav.TYPE_RELOAD;
  }
  return false;
};

export default function Player() {
  const audioRef = useRef<HTMLAudioElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const preloadRef = useRef<HTMLAudioElement | null>(null);
  const { activePlayer, currentEpisode, setCurrentEpisode, playLive } = usePlayer();
  const { theme } = useTheme();
  const { t } = useLocale();
  const lang = usePlaylistLang();
  const isDark = theme === 'dark';
  // Épisode issu des playlists AzuraCast (jamais affiché dans le widget SoundCloud)
  const isOnDemand = !!currentEpisode?.id?.startsWith('az:');
  // L'API du lecteur SoundCloud n'a pas pu être chargée (bloqueur de pub, réseau) :
  // on se rabat sur le lecteur intégré visible, qui fonctionne sans elle
  const [scApiFailed, setScApiFailed] = useState(false);
  const isScPodcast = activePlayer === 'podcast' && !isOnDemand;
  const useScEmbed = USE_SOUNDCLOUD_EMBED || scApiFailed;
  const showScEmbed = useScEmbed && isScPodcast;
  // Lecteur personnalisé : iframe SoundCloud invisible, pilotée par l'API Widget
  const showScCustom = !useScEmbed && isScPodcast && !!currentEpisode?.link;

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTrack, setCurrentTrack] = useState<{ title: string; artist: string } | null>(null);
  const [duration, setDuration] = useState(0);
  const [currentPosition, setCurrentPosition] = useState(0);
  const [isBuffering, setIsBuffering] = useState(false);
  // Lecteur SoundCloud intégré : joue-t-il en ce moment ? (sert à afficher ou non le titre du site)
  const [scPlaying, setScPlaying] = useState(false);
  const scIframeRef = useRef<HTMLIFrameElement>(null);
  const scWidgetRef = useRef<ScWidget | null>(null);
  const [liveStreamUrl, setLiveStreamUrl] = useState(DEFAULT_RADIO_STREAM_URL);
  const resumeIntentRef = useRef<{ shouldResume: boolean; target: 'live' | 'podcast' | null }>({
    shouldResume: false,
    target: null,
  });
  const initialEpisodeRef = useRef(true);
  const previousEpisodeIdRef = useRef<string | null>(null);
  const lastPlayRequestRef = useRef<number | null>(null);
  const playbackRestoredRef = useRef(false);
  const wasLivePlayingRef = useRef(false);
  const lastLiveUrlRef = useRef<string | null>(null);
  const lastLiveBaseUrlRef = useRef<string | null>(null);
  const lastLivePauseAtRef = useRef<number | null>(null);

  const failedSkipsRef = useRef(0);
  const resumeAttemptsRef = useRef(0);
  const resumePositionRef = useRef(0);
  const blobUrlRef = useRef<string | null>(null);
  const recoveryAbortRef = useRef<AbortController | null>(null);

  // URL de l'iframe SoundCloud : ne dépend QUE de l'épisode (pas du thème).
  // Si cette URL change, l'iframe se recharge et l'épisode redémarre (auto_play).
  const scEmbedUrl = useMemo(() => {
    if (!currentEpisode?.link) return null;
    const params = new URLSearchParams({
      url: currentEpisode.link,
      auto_play: 'true',
      visual: 'false',
      hide_related: 'true',
      show_comments: 'false',
      show_reposts: 'false',
      show_teaser: 'false',
      show_playcount: 'false',
      show_user: String(SC_WIDGET_USER),
      show_artwork: String(SC_WIDGET_ARTWORK),
      buying: 'false',
      sharing: 'false',
      download: 'false',
      liking: 'false',
      color: SC_ACCENT_COLOR,
    });
    return `https://w.soundcloud.com/player/?${params.toString()}`;
  }, [currentEpisode?.link]);

  // Annule le téléchargement du titre suivant s'il est en cours (changement de playlist, retour au direct)
  const abortPreload = () => {
    const p = preloadRef.current;
    if (p && p.getAttribute('src')) {
      p.removeAttribute('src');
      p.load();
    }
  };

  // Playlist à la demande : si un titre est illisible, on passe au suivant (3 essais d'affilée maximum)
  const skipBrokenTrack = (episodeId: string) => {
    failedSkipsRef.current += 1;
    if (failedSkipsRef.current > 3) {
      failedSkipsRef.current = 0;
      return;
    }
    const next = nextEpisode(episodeId);
    if (next) setCurrentEpisode(next);
  };

  // Firefox (ordinateur) : après une coupure, télécharge le fichier en entier (une seule requête continue),
  // puis reprend à la même seconde depuis la mémoire. Si le téléchargement échoue : titre suivant.
  const recoverWithFullDownload = async (
    audio: HTMLAudioElement,
    episodeId: string,
    position: number
  ) => {
    setIsBuffering(true);
    recoveryAbortRef.current?.abort();
    const controller = new AbortController();
    recoveryAbortRef.current = controller;
    try {
      const blobUrl = await fetchAsBlobUrl(audio.src, controller.signal);
      if (controller.signal.aborted) {
        URL.revokeObjectURL(blobUrl);
        return;
      }
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = blobUrl;
      audio.addEventListener(
        'loadedmetadata',
        () => {
          audio.currentTime = position;
          audio
            .play()
            .then(() => setIsPlaying(true))
            .catch(() => {});
        },
        { once: true }
      );
      audio.src = blobUrl;
      audio.load();
    } catch (err) {
      // Changement de titre pendant le téléchargement : rien à signaler
      if ((err as { name?: string })?.name === 'AbortError') return;
      console.warn('⚠️ Téléchargement complet impossible:', err);
      setIsBuffering(false);
      skipBrokenTrack(episodeId);
    }
  };

  // Playlist à la demande : si la lecture se coupe en cours de route (connexion qui lâche),
  // on recharge le même fichier et on reprend à la même seconde (2 essais max).
  // On ne passe au titre suivant que si la reprise échoue ou si le titre n'a jamais démarré.
  const handleOnDemandFailure = (audio: HTMLAudioElement, episodeId: string) => {
    const position = audio.currentTime;
    if (position > 2 && resumeAttemptsRef.current < 2) {
      resumeAttemptsRef.current += 1;
      resumePositionRef.current = position;
      // Firefox ordinateur : un seul téléchargement complet, puis reprise depuis la mémoire
      if (useFullDownload && !audio.src.startsWith('blob:')) {
        void recoverWithFullDownload(audio, episodeId, position);
        return;
      }
      audio.addEventListener(
        'loadedmetadata',
        () => {
          audio.currentTime = position;
          audio
            .play()
            .then(() => setIsPlaying(true))
            .catch(() => {});
        },
        { once: true }
      );
      audio.load();
      return;
    }
    resumeAttemptsRef.current = 0;
    skipBrokenTrack(episodeId);
  };

  const getLiveUrl = useCallback(() => {
    return buildLiveStreamUrl(liveStreamUrl);
  }, [liveStreamUrl]);

  const PLAYER_MIN_HEIGHT = 58;

  // Podcast SoundCloud : « Titre • Artiste (date) » est coupé au premier « • » pour reprendre
  // la présentation du direct (titre en gras, artiste en gris)
  const episodeTitleParts = (currentEpisode?.title ?? '').split(/\s+•\s+/);
  const episodeTitle = episodeTitleParts[0] ?? '';
  const episodeArtist = episodeTitleParts.slice(1).join(' • ');

  // Titre et artiste affichés dans la barre : ceux du direct, ou de la playlist en cours
  const onDemandMeta = isOnDemand ? getOnDemandMeta(currentEpisode) : null;
  const displayTrack = onDemandMeta
    ? { title: onDemandMeta.trackTitle, artist: onDemandMeta.artist }
    : currentTrack;
  // Direct ou playlist : si le titre correspond à une émission, il devient un lien vers sa page
  const showHref = useShowLink(displayTrack?.title, displayTrack?.artist);
  const HEADER_HEIGHT = 56;
  const LINE_HEIGHT = 2;

  useEffect(() => {
    let cancelled = false;
    fetch('/api/stream-config')
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled && data?.url) {
          setLiveStreamUrl(data.url);
        }
      })
      .catch((err) => console.warn('⚠️ Impossible de récupérer la config du flux:', err));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || playbackRestoredRef.current) return;
    const isReload = isReloadNavigation();
    try {
      const raw = window.sessionStorage.getItem(PLAYBACK_STORAGE_KEY);
      if (raw && !isReload) {
        const parsed = JSON.parse(raw) as { isPlaying?: boolean; activePlayer?: 'live' | 'podcast' };
        if (parsed?.isPlaying && (parsed.activePlayer === 'live' || parsed.activePlayer === 'podcast')) {
          resumeIntentRef.current = { shouldResume: true, target: parsed.activePlayer };
        }
      }
    } catch {
      // ignore
    }
    playbackRestoredRef.current = true;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.sessionStorage.setItem(
        PLAYBACK_STORAGE_KEY,
        JSON.stringify({ isPlaying, activePlayer })
      );
    } catch {
      // ignore
    }
  }, [isPlaying, activePlayer]);

  useEffect(() => {
    if (activePlayer === 'live') {
      wasLivePlayingRef.current = isPlaying;
    } else {
      wasLivePlayingRef.current = false;
    }
  }, [activePlayer, isPlaying]);

  useEffect(() => {
    const currentId = currentEpisode?.id ?? null;
    if (currentId && currentId !== previousEpisodeIdRef.current) {
      if (initialEpisodeRef.current) {
        initialEpisodeRef.current = false;
      } else {
        resumeIntentRef.current = { shouldResume: true, target: 'podcast' };
      }
    } else if (!currentId && initialEpisodeRef.current) {
      initialEpisodeRef.current = false;
    }
    previousEpisodeIdRef.current = currentId;
  }, [currentEpisode?.id]);

  useEffect(() => {
    if (activePlayer !== 'live') {
      setCurrentTrack(null);
      return;
    }

    const fetchTrackInfo = async () => {
      try {
        const res = await fetch(TRACK_INFO_URL);
        const data = await res.json();
        if (data) {
          const title = (data.title ?? '').trim();
          const artist = (data.artist ?? '').trim();

          if (title || artist) {
            setCurrentTrack({
              title: title || artist,
              artist: artist && title ? artist : artist && !title ? artist : '',
            });
            return;
          }
        } else {
          setCurrentTrack(null);
        }
      } catch {
        setCurrentTrack(null);
      }
    };

    fetchTrackInfo();
    const interval = setInterval(fetchTrackInfo, 15000);
    return () => clearInterval(interval);
  }, [activePlayer]);

  // Gestion audio (MP3 / HLS / Live)
  useEffect(() => {
    // Épisodes SoundCloud : le son vient de l'iframe SoundCloud, pas de l'élément <audio>
    if (showScEmbed || showScCustom) return;
    if (!audioRef.current) return;
    const audio = audioRef.current;
    let hlsInstance: Hls | null = null;
    let cancelled = false;

    const cleanup = () => {
      if (hlsInstance) {
        hlsInstance.destroy();
        hlsInstance = null;
      }
      if (analyserRef.current) {
        analyserRef.current.disconnect();
        analyserRef.current = null;
      }
      // Annule une reprise en cours et libère la mémoire du titre téléchargé en entier (Firefox)
      recoveryAbortRef.current?.abort();
      recoveryAbortRef.current = null;
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };

    const resetResumeIntent = () => {
      resumeIntentRef.current = { shouldResume: false, target: null };
    };

    cleanup();

    if (activePlayer === 'live') {
      const liveUrl = getLiveUrl();
      const shouldSwitch = !audio.src || lastLiveBaseUrlRef.current !== liveStreamUrl;
      if (shouldSwitch) {
        lastLiveBaseUrlRef.current = liveStreamUrl;
        lastLiveUrlRef.current = liveUrl;
        audio.src = liveUrl;
        audio.load();
      }
    }

    const setupPodcastPlayback = async () => {
      if (!currentEpisode) return;
      setCurrentPosition(0);
      setDuration(0);

      const resolved = await resolveStreamSource(currentEpisode);
      if (!resolved || cancelled) {
        console.warn('⚠️ Impossible de récupérer une URL de lecture pour', currentEpisode?.id);
        resetResumeIntent();
        setIsPlaying(false);
        return;
      }

      const { url, protocol } = resolved;
      // Le lecteur n'est plus sur le flux direct : force son rechargement au retour en live
      lastLiveBaseUrlRef.current = null;
      resumeAttemptsRef.current = 0;
      // Si on lance autre chose que le titre préchargé, on annule ce téléchargement
      if (preloadRef.current && preloadRef.current.src !== url) abortPreload();
      const playRequestId =
        typeof currentEpisode.playRequestId === 'number' ? currentEpisode.playRequestId : null;
      const isManualRequest =
        playRequestId !== null && playRequestId !== lastPlayRequestRef.current;
      if (isManualRequest) {
        lastPlayRequestRef.current = playRequestId;
      }

      const shouldAutoPlay =
        isManualRequest ||
        (resumeIntentRef.current.shouldResume &&
          resumeIntentRef.current.target === 'podcast');

      const handleAutoPlay = (errorLabel: string) => {
        if (!shouldAutoPlay) {
          setIsPlaying(false);
          resetResumeIntent();
          return;
        }
        audio
          .play()
          .then(() => setIsPlaying(true))
          .catch((err) => {
            // Annulation normale quand on change de titre : rien à signaler
            if (err?.name === 'AbortError') return;
            console.error(errorLabel, err, 'URL:', url);
            setIsPlaying(false);
            if (err?.name === 'NotSupportedError' && currentEpisode.id.startsWith('az:')) {
              skipBrokenTrack(currentEpisode.id);
            }
          })
          .finally(() => {
            resetResumeIntent();
          });
      };

      if (protocol === 'hls') {
        if (Hls.isSupported()) {
          hlsInstance = new Hls();
          hlsInstance.loadSource(url);
          hlsInstance.attachMedia(audio);
          hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
            if (!cancelled) {
              handleAutoPlay('❌ Erreur lecture HLS:');
            }
          });
        } else if (audio.canPlayType('application/vnd.apple.mpegurl')) {
          audio.src = url;
          audio.load();
          handleAutoPlay('❌ Erreur lecture HLS (Safari):');
        } else {
          console.warn('⚠️ HLS non supporté dans ce navigateur');
          resetResumeIntent();
        }
      } else {
        audio.src = url;
        audio.load();
        handleAutoPlay('❌ Erreur lecture MP3:');
      }
    };

    if (activePlayer === 'podcast' && currentEpisode?.audioUrl) {
      setupPodcastPlayback();
      return () => {
        cancelled = true;
        cleanup();
      };
    }

    if (activePlayer === 'live') {
      const liveUrl = getLiveUrl();
      if (!audio.src || lastLiveBaseUrlRef.current !== liveStreamUrl) {
        lastLiveBaseUrlRef.current = liveStreamUrl;
        lastLiveUrlRef.current = liveUrl;
        audio.src = liveUrl;
      }
      audio.load();
      setCurrentPosition(0);
      setDuration(0);

      const shouldAutoPlay =
        (resumeIntentRef.current.shouldResume && resumeIntentRef.current.target === 'live') ||
        wasLivePlayingRef.current;

      setIsPlaying(false);
      resetResumeIntent();
      wasLivePlayingRef.current = false;

      return () => {
        cleanup();
      };
    }

    resetResumeIntent();

    return () => {
      cleanup();
    };
  }, [activePlayer, currentEpisode, liveStreamUrl]);

  useEffect(() => {
    if (showScEmbed || showScCustom) return;
    const audio = audioRef.current;
    if (!audio) return;

    const onLoadedMetadata = () => setDuration(audio.duration || 0);
    const onTimeUpdate = () => {
      setCurrentPosition(audio.currentTime);
      // Après une reprise, si la lecture avance bien pendant 30 s, on repart à zéro :
      // un fichier d'une heure peut ainsi être repris plusieurs fois sans être abandonné
      if (resumeAttemptsRef.current > 0 && audio.currentTime - resumePositionRef.current > 30) {
        resumeAttemptsRef.current = 0;
      }
      // Playlist à la demande : on ne précharge le titre suivant que dans les 45 dernières secondes
      // (désactivé sur Firefox, voir isFirefox en haut du fichier)
      if (
        !isFirefox &&
        currentEpisode?.id?.startsWith('az:') &&
        Number.isFinite(audio.duration) &&
        audio.duration - audio.currentTime < 45
      ) {
        const nxt = peekNext(currentEpisode.id);
        if (nxt) {
          preloadRef.current ??= new Audio();
          preloadRef.current.preload = 'auto';
          if (preloadRef.current.src !== nxt.audioUrl) preloadRef.current.src = nxt.audioUrl;
        }
      }
    };
    const onError = () => {
      if (!audio.src) return;
      const mediaError = audio.error;
      const details = mediaError
        ? { code: mediaError.code, message: mediaError.message, type: mediaError.constructor?.name }
        : null;
      console.warn('⚠️ Erreur audio', details, 'URL:', audio.src, {
        currentTime: audio.currentTime,
        duration: audio.duration,
        networkState: audio.networkState,
      });
      setIsPlaying(false);
      setIsBuffering(false);
      if (currentEpisode?.id?.startsWith('az:') && mediaError && mediaError.code !== 1) {
        handleOnDemandFailure(audio, currentEpisode.id);
      }
    };
    const onEnded = () => {
      setIsPlaying(false);
      // Playlist à la demande : on enchaîne automatiquement sur le titre suivant
      if (currentEpisode?.id?.startsWith('az:')) {
        // Fin anormale (le flux s'arrête bien avant la durée annoncée) : on tente de reprendre
        // (pas pour un fichier déjà entièrement en mémoire : sa fin est alors la vraie fin)
        if (
          !audio.src.startsWith('blob:') &&
          Number.isFinite(audio.duration) &&
          audio.duration - audio.currentTime > 10
        ) {
          console.warn('⚠️ Lecture interrompue avant la fin', {
            currentTime: audio.currentTime,
            duration: audio.duration,
          });
          handleOnDemandFailure(audio, currentEpisode.id);
          return;
        }
        const next = nextEpisode(currentEpisode.id);
        if (next) setCurrentEpisode(next);
      }
    };
    const onWaiting = () => setIsBuffering(true);
    const onPlaying = () => {
      setIsBuffering(false);
      failedSkipsRef.current = 0;
    };
    const onCanPlay = () => setIsBuffering(false);

    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('error', onError);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('canplay', onCanPlay);

    return () => {
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('error', onError);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('canplay', onCanPlay);
    };
  }, [activePlayer, currentEpisode]);

  const togglePlay = () => {
    if (showScEmbed) return;
    // Lecteur personnalisé : on commande l'iframe SoundCloud, l'état revient par les événements PLAY / PAUSE
    if (showScCustom) {
      scWidgetRef.current?.toggle();
      return;
    }
    const audio = audioRef.current;
    if (!audio) return;

    if (activePlayer === 'live') {
      if (isPlaying) {
        audio.pause();
        lastLivePauseAtRef.current = Date.now();
        setIsPlaying(false);
        setIsBuffering(false);
      } else {
        setIsBuffering(true);
        const pausedAt = lastLivePauseAtRef.current;
        const shouldRefresh = pausedAt ? Date.now() - pausedAt > 10000 : false;
        if (!audio.src || shouldRefresh) {
          const liveUrl = getLiveUrl();
          lastLiveUrlRef.current = liveUrl;
          audio.src = liveUrl;
        }
        audio.muted = false;
        audio.load();
        audio
          .play()
          .then(() => setIsPlaying(true))
          .catch(err => {
            console.warn('⚠️ Erreur lecture live:', err);
            setIsBuffering(false);
          });
      }
      return;
    }

    if (isPlaying) {
      audio.pause();
      setIsPlaying(false);
    } else {
      audio
        .play()
        .then(() => setIsPlaying(true))
        .catch(err => console.warn('⚠️ Erreur lecture:', err));
    }
  };

  const onSeek = (e: ChangeEvent<HTMLInputElement>) => {
    const time = Number(e.target.value);
    if (showScCustom) {
      scWidgetRef.current?.seekTo(time * 1000);
    } else if (audioRef.current) {
      audioRef.current.currentTime = time;
    }
    setCurrentPosition(time);
  };

  const onClosePodcast = () => {
    abortPreload();
    playLive();
    setCurrentEpisode(null);
    setIsPlaying(false);
    setScPlaying(false);
  };

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const body = document.body;
    if (!body) return;

    body.dataset.player = isPlaying ? 'playing' : 'idle';

    return () => {
      body.dataset.player = 'idle';
    };
  }, [isPlaying]);

  const containerTone = isDark
    ? 'bg-[var(--background)] text-[var(--foreground)] supports-[backdrop-filter]:bg-[var(--background)]/90'
    : 'bg-[var(--background)] text-[var(--foreground)] supports-[backdrop-filter]:bg-[var(--background)]/90';

  useEffect(() => {
    if (typeof window === "undefined") return;

    const computeOffset = () => {
      const node = containerRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      const offset = HEADER_HEIGHT + LINE_HEIGHT + rect.height;
      document.documentElement.style.setProperty("--player-offset", `${offset}px`);
    };

    const handleResize = () => computeOffset();

    computeOffset();
    window.addEventListener("resize", handleResize);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && containerRef.current) {
      resizeObserver = new ResizeObserver(() => computeOffset());
      resizeObserver.observe(containerRef.current);
    }

    return () => {
      window.removeEventListener("resize", handleResize);
      if (resizeObserver) resizeObserver.disconnect();
      document.documentElement.style.removeProperty("--player-offset");
    };
  }, []);

  // Écoute le lecteur SoundCloud (API Widget officielle) :
  //  - mode intégré visible : sert seulement à savoir s'il joue (pour afficher le titre du site)
  //  - mode personnalisé : l'iframe est invisible, on récupère l'état de lecture, la position et la durée
  useEffect(() => {
    if (!(showScEmbed || showScCustom) || !currentEpisode) return;
    const iframe = scIframeRef.current;
    if (!iframe) return;
    const custom = showScCustom;
    let cancelled = false;
    let widget: ScWidget | null = null;
    setScPlaying(false);
    if (custom) {
      setIsPlaying(false);
      setCurrentPosition(0);
      setDuration(0);
    }
    // Aide au diagnostic : visible dans la console du navigateur (F12)
    console.info('[SoundCloud] lecteur', custom ? 'personnalisé' : 'intégré visible', {
      NEXT_PUBLIC_USE_SC_EMBED: process.env.NEXT_PUBLIC_USE_SC_EMBED,
    });

    loadScWidgetApi()
      .then(() => {
        if (cancelled || !window.SC) return;
        widget = window.SC.Widget(iframe);
        scWidgetRef.current = widget;
        const events = window.SC.Widget.Events;
        const setPlaying = (value: boolean) => {
          setScPlaying(value);
          if (custom) setIsPlaying(value);
        };
        const readDuration = () =>
          widget?.getDuration((ms) => {
            if (!cancelled && ms > 0) setDuration(ms / 1000);
          });
        const on = (event: string, handler: (data?: ScEventData) => void) =>
          widget?.bind(event, (data) => {
            if (!cancelled) handler(data);
          });

        on(events.PLAY, () => {
          setPlaying(true);
          if (custom) readDuration();
        });
        on(events.PAUSE, () => setPlaying(false));
        on(events.FINISH, () => setPlaying(false));
        on(events.PLAY_PROGRESS, (data) => {
          if (custom) {
            if (typeof data?.currentPosition === 'number') setCurrentPosition(data.currentPosition / 1000);
          } else {
            setScPlaying(true); // au cas où « play » serait passé avant la connexion
          }
        });

        if (custom) {
          on(events.READY, readDuration);
          // Si le lecteur était déjà prêt (voire déjà en lecture) avant qu'on se connecte à lui
          readDuration();
          widget.isPaused((paused) => {
            if (!cancelled) setPlaying(!paused);
          });
        }
      })
      .catch((err) => {
        console.warn('⚠️ API du lecteur SoundCloud indisponible:', err);
        if (cancelled) return;
        if (custom) {
          // Impossible de piloter l'iframe : repli sur le lecteur SoundCloud intégré, visible
          setScApiFailed(true);
        } else {
          // Sans l'API on ne sait pas s'il joue : mieux vaut afficher le titre (quitte à le voir en double)
          setScPlaying(true);
        }
      });

    return () => {
      cancelled = true;
      scWidgetRef.current = null;
      try {
        const events = window.SC?.Widget.Events;
        if (widget && events) {
          [events.PLAY, events.PLAY_PROGRESS, events.PAUSE, events.FINISH, events.READY].forEach((e) =>
            widget?.unbind(e)
          );
        }
      } catch {
        // l'iframe n'existe plus : rien à nettoyer
      }
    };
  }, [showScEmbed, showScCustom, currentEpisode?.id]);

  let innerContent: React.ReactNode;
  if (showScEmbed && currentEpisode && scEmbedUrl) {
    // Le lecteur reste intact et visible : SoundCloud interdit de masquer
    // ou de modifier ses mentions (logo, lien vers le titre).
    innerContent = (
      <div className="container mx-auto flex flex-wrap items-center gap-3 px-4 py-2">
        <BackToLiveButton onClick={onClosePodcast} label={t('player.backToLive')} />

        {SC_SHOW_ARTWORK ? (
          <Link
            href={getEpisodePageUrl(currentEpisode)}
            aria-label={currentEpisode.title}
            className="flex-shrink-0 rounded-md transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <img
              src={currentEpisode.artworkUrl}
              alt=""
              style={{ width: SC_ARTWORK_SIZE, height: SC_ARTWORK_SIZE }}
              className="block rounded-md object-cover"
            />
          </Link>
        ) : null}

        {SC_SHOW_TITLE && scPlaying ? (
          // Même présentation que le titre du direct : en gras, défilant s'il est trop long
          <div className="min-w-0 max-w-full overflow-hidden sm:max-w-[28%]">
            <div className="animate-marquee whitespace-nowrap max-sm:!animate-none max-sm:!whitespace-normal">
              <Link
                href={getEpisodePageUrl(currentEpisode)}
                className="text-sm font-semibold underline-offset-4 hover:underline"
              >
                {currentEpisode.title}
              </Link>
            </div>
          </div>
        ) : null}

        {/* Mode sombre : pastille claire autour du lecteur (il est toujours blanc) */}
        <div
          className={`flex min-w-[200px] flex-1 items-center overflow-hidden rounded-full ${
            isDark ? SC_DARK_WRAPPER : 'bg-transparent'
          }`}
          style={{ minHeight: 40 }}
        >
          <iframe
            ref={scIframeRef}
            key={currentEpisode.id}
            title={currentEpisode.title}
            height={SC_WIDGET_HEIGHT}
            allow="autoplay"
            src={scEmbedUrl}
            className="block w-full border-0"
          />
        </div>
      </div>
    );
  } else {
    innerContent = (
      <>
        {showScCustom && currentEpisode && scEmbedUrl ? (
          // Lecteur personnalisé : l'iframe SoundCloud fait le son mais reste invisible.
          // Pas d'élément <audio> ici : le flux direct est donc coupé pendant l'écoute.
          <iframe
            ref={scIframeRef}
            key={currentEpisode.id}
            title=""
            aria-hidden="true"
            tabIndex={-1}
            allow="autoplay"
            src={scEmbedUrl}
            className="pointer-events-none absolute h-px w-px border-0 opacity-0"
          />
        ) : (
          <audio ref={audioRef} preload="auto" />
        )}
        {analyserRef.current && isPlaying ? <AudioVisualizer analyser={analyserRef.current} /> : null}

        <div className="container mx-auto px-4 py-2 flex flex-col gap-3 sm:flex-row sm:flex-nowrap sm:items-center sm:gap-4 sm:justify-between">
          {activePlayer === 'live' || isOnDemand ? (
            <div className="flex flex-wrap items-center gap-3 w-full">
              {isOnDemand && (
                <BackToLiveButton onClick={onClosePodcast} label={t('player.backToLive')} />
              )}

              <Button
                variant="ghost"
                size="sm"
                onClick={togglePlay}
                className={`rounded-full h-10 w-10 flex-shrink-0 transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 ${
                  isPlaying
                    ? 'bg-[var(--primary)] text-[var(--primary-foreground)] hover:bg-[var(--primary)]/90'
                    : isDark
                      ? 'border border-white/15 bg-black text-white hover:bg-white/10'
                      : 'border border-primary/30 bg-[var(--white)] text-[var(--foreground)] hover:bg-[var(--primary)]/10'
                }`}
              >
                {isPlaying ? (
                  <Pause className="h-4 w-4" />
                ) : isBuffering ? (
                  <span
                    className="inline-flex h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
                    aria-hidden="true"
                  />
                ) : (
                  <Play className="h-4 w-4 ml-0.5" />
                )}
              </Button>

              {isOnDemand ? (
                <PlaylistMenu>
                  <PlaylistIcon key={getPlaylistName()} name={getPlaylistName()} size={24} />
                  <span className="text-xs font-medium uppercase tracking-wide">
                    {playlistLabel(getPlaylistName(), lang)}
                  </span>
                </PlaylistMenu>
              ) : (
                <PlaylistMenu>
                  <div className="w-2 h-2 bg-red-500 rounded-full animate-pulse" />
                  <span className="text-xs font-medium">LIVE</span>
                </PlaylistMenu>
              )}

              {/* Une seule ligne même sur mobile : le titre prend la place restante (et défile s'il est trop long) */}
              {/* Playlist choisie sur mobile : le titre passe sur sa propre ligne pour ne pas tout entasser */}
              <div
                className={
                  isOnDemand
                    ? 'w-full min-w-0 overflow-hidden sm:w-auto sm:min-w-[200px] sm:flex-1'
                    : 'min-w-[120px] flex-1 overflow-hidden sm:min-w-[200px]'
                }
              >
                <div className="animate-marquee whitespace-nowrap">
                  {displayTrack ? (
                    <div className="flex flex-nowrap items-center gap-x-2">
                      {showHref ? (
                        <Link href={showHref} className="text-sm font-semibold underline-offset-4 hover:underline">
                          {displayTrack.title}
                        </Link>
                      ) : (
                        <span className="text-sm font-semibold">
                          {displayTrack.title}
                        </span>
                      )}
                      {displayTrack.artist ? (
                        <>
                          <span className="text-sm opacity-60">•</span>
                          <span className="text-sm opacity-70">{displayTrack.artist}</span>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          ) : currentEpisode ? (
            <div className="flex flex-col w-full gap-3 sm:flex-row sm:items-center sm:gap-4">
              {/* Mobile : une seule rangée (retour, pochette, lecture, titre) puis la barre de progression */}
              <div className="flex items-center gap-3 sm:flex-wrap">
                <BackToLiveButton onClick={onClosePodcast} label={t("player.backToLive")} />

                <Button
                  variant="ghost"
                  size="sm"
                  onClick={togglePlay}
                  className={`rounded-full h-10 w-10 flex-shrink-0 transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 ${
                    isPlaying
                      ? 'bg-[var(--primary)] text-[var(--primary-foreground)] hover:bg-[var(--primary)]/90'
                      : isDark
                        ? 'border border-white/15 bg-black text-white hover:bg-white/10'
                        : 'border border-primary/30 bg-[var(--white)] text-[var(--foreground)] hover:bg-[var(--primary)]/10'
                  }`}
                >
                  {isPlaying ? (
                    <Pause className="h-4 w-4" />
                  ) : (
                    <Play className="h-4 w-4 ml-0.5" />
                  )}
                </Button>

                {/* Pochette de l'épisode (après le bouton lecture, avant le titre), lien vers sa page sur le site */}
                {currentEpisode.artworkUrl ? (
                  <Link
                    href={getEpisodePageUrl(currentEpisode)}
                    aria-label={currentEpisode.title}
                    className="flex-shrink-0 rounded-md transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={currentEpisode.artworkUrl}
                      alt=""
                      style={{ width: SC_ARTWORK_SIZE, height: SC_ARTWORK_SIZE }}
                      className="block rounded-md object-cover"
                    />
                  </Link>
                ) : null}

                {/* Même forme que le direct : titre en gras (lien vers l'épisode) • artiste */}
                <div className="min-w-0 flex-1 overflow-hidden sm:min-w-[200px]">
                  <div className="animate-marquee whitespace-nowrap max-sm:!animate-none max-sm:!whitespace-normal">
                    <div className="flex flex-col leading-tight sm:flex-row sm:items-center sm:gap-x-2">
                      <Link
                        href={getEpisodePageUrl(currentEpisode)}
                        className="text-sm font-semibold underline-offset-4 hover:underline"
                      >
                        {episodeTitle}
                      </Link>
                      {episodeArtist ? (
                        <>
                          <span className="hidden text-sm opacity-60 sm:inline">•</span>
                          <span className="text-xs opacity-70 sm:text-sm">{episodeArtist}</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-3 w-full sm:w-auto sm:flex-1">
                <input
                  type="range"
                  min={0}
                  max={duration || 0}
                  value={currentPosition}
                  onChange={onSeek}
                  step={0.1}
                  className="soundcloud-range min-w-0 flex-1"
                  aria-label="Progression du podcast"
                />
                <div className="whitespace-nowrap text-right text-xs tabular-nums opacity-70 sm:w-12">
                  {formatDuration(currentPosition)}
                </div>
                {/* Logo officiel SoundCloud, lien vers la page du morceau sur SoundCloud */}
                <a
                  href={currentEpisode.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={t("player.soundcloud")}
                  aria-label={t("player.soundcloud")}
                  className="flex-shrink-0 transition-opacity hover:opacity-80"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={isDark ? SC_LOGO_DARK_BG : SC_LOGO_LIGHT_BG}
                    alt="SoundCloud"
                    className="block h-7 w-auto sm:h-9"
                  />
                </a>
              </div>
            </div>
          ) : null}
        </div>
      </>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`sticky z-40 border-t backdrop-blur transition-colors border-transparent ${containerTone}`}
      style={{ top: HEADER_HEIGHT + LINE_HEIGHT, minHeight: `${PLAYER_MIN_HEIGHT}px` }}
    >
      {innerContent}
    </div>
  );
}

// Retour au direct : juste la flèche et « LIVE », sans cadre, dans la police du site.
// `label` n'est lu que par les lecteurs d'écran.
function BackToLiveButton({ onClick, label }: { onClick: () => void; label: string }) {
  const { theme } = useTheme();
  const isDark = theme === 'dark';
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`h-10 flex-shrink-0 gap-1.5 rounded-full border-0 px-3 shadow-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 ${
        isDark
          ? 'text-white hover:bg-white/10 hover:text-white'
          : 'text-[var(--foreground)] hover:bg-[var(--primary)]/10'
      }`}
    >
      <ArrowLeft className="h-4 w-4" />
      <span className="text-xs font-medium tracking-wide">LIVE</span>
    </Button>
  );
}

function formatDuration(seconds: number) {
  if (isNaN(seconds)) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}