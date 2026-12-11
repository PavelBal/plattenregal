import { t } from '../i18n/i18n.js';

export async function compressImageFile(file, maxDim = 640, quality = 0.8) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(t('cover.error.unreadable')));
    reader.readAsDataURL(file);
  });

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(t('cover.error.invalidFormat')));
    el.src = dataUrl;
  });

  let { width, height } = img;
  if (width > maxDim || height > maxDim) {
    const scale = maxDim / Math.max(width, height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#111114';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  const compressedDataUrl = canvas.toDataURL('image/jpeg', quality);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  const base64 = compressedDataUrl.split(',')[1];

  return {
    blob,
    dataUrl: compressedDataUrl,
    base64,
    mimeType: 'image/jpeg',
    width,
    height
  };
}

export async function searchOfficialCovers(artist, title) {
  const query = [artist, title].filter(Boolean).join(' ').trim();
  if (!query) return [];

  const results = [];

  // Primary: iTunes Search API (fast, CORS-friendly, crisp 600x600 covers)
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=album&limit=8`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      for (const r of (data.results || [])) {
        if (!r.artworkUrl100) continue;
        results.push({
          source: 'iTunes',
          artist: r.artistName || '',
          title: r.collectionName || '',
          year: r.releaseDate ? parseInt(r.releaseDate.slice(0, 4), 10) : null,
          genre: r.primaryGenreName || '',
          coverUrl: r.artworkUrl100.replace('100x100bb', '600x600bb'),
          thumbUrl: r.artworkUrl100
        });
      }
    }
  } catch (err) {
    console.warn('iTunes cover search failed:', err);
  }

  // Fallback: MusicBrainz + Cover Art Archive if iTunes returned few/no hits
  if (results.length < 3) {
    try {
      const mbQuery = encodeURIComponent(
        artist && title ? `artist:"${artist}" AND release:"${title}"` : query
      );
      const mbUrl = `https://musicbrainz.org/ws/2/release/?query=${mbQuery}&fmt=json&limit=5`;
      const res = await fetch(mbUrl, {
        headers: { Accept: 'application/json' }
      });
      if (res.ok) {
        const data = await res.json();
        for (const rel of (data.releases || [])) {
          if (!rel.id) continue;
          const coverUrl = `https://coverartarchive.org/release/${rel.id}/front-500`;
          results.push({
            source: 'CoverArtArchive',
            artist: rel['artist-credit']?.[0]?.name || artist || '',
            title: rel.title || title || '',
            year: rel.date ? parseInt(rel.date.slice(0, 4), 10) : null,
            genre: '',
            coverUrl,
            thumbUrl: `https://coverartarchive.org/release/${rel.id}/front-250`
          });
        }
      }
    } catch (err) {
      console.warn('MusicBrainz cover search failed:', err);
    }
  }

  return results;
}
