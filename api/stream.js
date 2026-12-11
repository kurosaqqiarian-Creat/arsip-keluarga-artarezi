export const config = {
  runtime: 'edge',
};

const VALID_DRIVE_ID = /^[a-zA-Z0-9_-]{10,120}$/;
const SAFE_MEDIA_MIME = /^(audio|video)\/[a-zA-Z0-9.+-]+$/;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB per chunk agar lompat metadata MP4 (moov) stabil

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
    ...extra,
  };
}

export default async function handler(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'Method tidak didukung' }), {
      status: 405,
      headers: corsHeaders({ 'Content-Type': 'application/json' }),
    });
  }

  const url = new URL(request.url);
  const fileId = (url.searchParams.get('id') || '').trim();
  const requestedMime = (url.searchParams.get('mime') || '').trim().toLowerCase();

  if (!VALID_DRIVE_ID.test(fileId)) {
    return new Response(JSON.stringify({ error: 'Drive File ID tidak valid.' }), {
      status: 400,
      headers: corsHeaders({ 'Content-Type': 'application/json' }),
    });
  }

  const apiKey = (process.env.GOOGLE_DRIVE_API_KEY || '').trim();
  const targetUrl = apiKey
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(apiKey)}`
    : `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;

  const isHead = request.method === 'HEAD';
  const clientRange = request.headers.get('range');

  const upstreamHeaders = new Headers();
  upstreamHeaders.set('Accept-Encoding', 'identity');

  if (isHead) {
    upstreamHeaders.set('Range', 'bytes=0-0');
  } else if (clientRange) {
    const match = clientRange.match(/^bytes=(\d+)-(\d*)$/i);
    if (match) {
      const start = Number(match[1]);
      const reqEnd = match[2] ? Number(match[2]) : null;
      const maxEnd = start + MAX_CHUNK_BYTES - 1;
      const cappedEnd = reqEnd !== null && reqEnd >= start ? Math.min(reqEnd, maxEnd) : maxEnd;
      upstreamHeaders.set('Range', `bytes=${start}-${cappedEnd}`);
    } else {
      upstreamHeaders.set('Range', clientRange);
    }
  }

  try {
    const upstream = await fetch(targetUrl, {
      method: 'GET',
      headers: upstreamHeaders,
      redirect: 'follow',
    });

    const upstreamType = (upstream.headers.get('content-type') || '').toLowerCase();

    if (!upstream.ok && upstream.status !== 206) {
      let detail = '';
      try {
        const errJson = await upstream.json();
        detail = errJson?.error?.message || '';
      } catch (e) {}
      return new Response(
        JSON.stringify({
          error: `Google Drive menolak stream (HTTP ${upstream.status})${detail ? ': ' + detail : ''}`,
          hasApiKey: Boolean(apiKey),
        }),
        {
          status: upstream.status,
          headers: corsHeaders({
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          }),
        }
      );
    }

    if (upstreamType.startsWith('text/html')) {
      return new Response(
        JSON.stringify({
          error: 'Google Drive mengembalikan halaman HTML, bukan stream media. Pastikan GOOGLE_DRIVE_API_KEY aktif dan sudah Redeploy.',
          hasApiKey: Boolean(apiKey),
        }),
        {
          status: 502,
          headers: corsHeaders({
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          }),
        }
      );
    }

    let finalMime = upstreamType.split(';')[0].trim();
    if (
      !finalMime ||
      finalMime === 'application/octet-stream' ||
      finalMime === 'video/quicktime' ||
      finalMime === 'video/x-matroska' ||
      finalMime === 'video/3gpp'
    ) {
      finalMime = SAFE_MEDIA_MIME.test(requestedMime) ? requestedMime : 'video/mp4';
    }

    const resHeaders = new Headers(
      corsHeaders({
        'Accept-Ranges': 'bytes',
        'Content-Type': finalMime,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Vary': 'Range',
      })
    );

    if (isHead) {
      const contentRange = upstream.headers.get('content-range');
      const totalMatch = contentRange && contentRange.match(/\/(\d+)$/);
      if (totalMatch) {
        resHeaders.set('Content-Length', totalMatch[1]);
      } else if (upstream.headers.get('content-length')) {
        resHeaders.set('Content-Length', upstream.headers.get('content-length'));
      }
      return new Response(null, { status: 200, headers: resHeaders });
    }

    if (upstream.headers.get('content-length')) {
      resHeaders.set('Content-Length', upstream.headers.get('content-length'));
    }
    if (upstream.headers.get('content-range')) {
      resHeaders.set('Content-Range', upstream.headers.get('content-range'));
    }
    if (upstream.headers.get('etag')) {
      resHeaders.set('ETag', upstream.headers.get('etag'));
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: resHeaders,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: 'Gagal menghubungi Google Drive: ' + err.message,
        hasApiKey: Boolean(apiKey),
      }),
      {
        status: 502,
        headers: corsHeaders({
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        }),
      }
    );
  }
}
