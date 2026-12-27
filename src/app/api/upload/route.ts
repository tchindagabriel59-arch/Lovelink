import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUserId } from '@/lib/auth';
import { logApiCall } from '@/lib/api-logger';
import { v2 as cloudinary } from 'cloudinary';

export const runtime = 'nodejs';
export const maxDuration = 60;

// Configuration Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  const startTime = Date.now();
  const endpoint = "/api/upload";
  const method = "POST";
  const userAgent = request.headers.get("user-agent") || undefined;
  const ipAddress =
    request.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
    request.headers.get("x-real-ip") ||
    undefined;

  const userId = await getCurrentUserId();
  if (!userId) {
    logApiCall({
      endpoint,
      method,
      statusCode: 401,
      durationMs: Date.now() - startTime,
      errorMessage: "Upload refusé : utilisateur non authentifié",
      userAgent,
      ipAddress,
    });
    return NextResponse.json({ error: "Authentification requise" }, { status: 401 });
  }

  try {
    // Vérifier config Cloudinary
    if (
      !process.env.CLOUDINARY_CLOUD_NAME ||
      !process.env.CLOUDINARY_API_KEY ||
      !process.env.CLOUDINARY_API_SECRET
    ) {
      console.error("[UPLOAD] Configuration Cloudinary manquante");

      logApiCall({
        endpoint,
        method,
        statusCode: 500,
        durationMs: Date.now() - startTime,
        userId,
        errorMessage: "Configuration Cloudinary manquante dans les env vars",
        userAgent,
        ipAddress,
      });

      return NextResponse.json(
        { error: "Configuration serveur manquante. Contacte le support." },
        { status: 500 }
      );
    }

    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > 10 * 1024 * 1024) {
      return NextResponse.json({ error: "Photo trop lourde. Maximum : 10 MB" }, { status: 413 });
    }

    if (!request.body) {
      logApiCall({
        endpoint,
        method,
        statusCode: 400,
        durationMs: Date.now() - startTime,
        userId,
        errorMessage: "Aucun fichier fourni (body vide)",
        userAgent,
        ipAddress,
      });

      return NextResponse.json(
        { error: "Aucun fichier fourni" },
        { status: 400 }
      );
    }

    // Lire le flux avec une limite stricte pour éviter de charger un body illimité en mémoire.
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const maxUploadBytes = 10 * 1024 * 1024;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;

      if (totalBytes > maxUploadBytes) {
        await reader.cancel();
        return NextResponse.json({ error: "Photo trop lourde. Maximum : 10 MB" }, { status: 413 });
      }

      chunks.push(value);
    }

    const buffer = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      buffer.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const sizeInMB = totalBytes / (1024 * 1024);

    console.log(`[UPLOAD] Fichier reçu : ${sizeInMB.toFixed(2)} MB`);

    // Vérification taille (10 MB = raisonnable pour photos)
    if (buffer.byteLength > 10 * 1024 * 1024) {
      logApiCall({
        endpoint,
        method,
        statusCode: 400,
        durationMs: Date.now() - startTime,
        userId,
        errorMessage: `Fichier trop lourd : ${sizeInMB.toFixed(1)} MB (max 10 MB)`,
        userAgent,
        ipAddress,
      });

      return NextResponse.json(
        {
          error: `Photo trop lourde (${sizeInMB.toFixed(1)} MB). Maximum : 10 MB`,
        },
        { status: 400 }
      );
    }

    if (buffer.byteLength === 0) {
      logApiCall({
        endpoint,
        method,
        statusCode: 400,
        durationMs: Date.now() - startTime,
        userId,
        errorMessage: "Fichier vide (0 bytes)",
        userAgent,
        ipAddress,
      });

      return NextResponse.json({ error: "Fichier vide" }, { status: 400 });
    }

    // Détecter le véritable format à partir de la signature binaire (pas du Content-Type client).
    const bytes = Buffer.from(buffer);
    const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isPng = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const isWebp = bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
    const isGif = bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6));

    const isHeic = bytes.length >= 12 && bytes.toString("ascii", 4, 8) === "ftyp" &&
      ["heic", "heix", "mif1", "msf1", "heif", "avif"].includes(bytes.toString("ascii", 8, 12));

    const mimeType = isHeic ? "image/heic" : isJpeg ? "image/jpeg" : isPng ? "image/png" : isWebp ? "image/webp" : isGif ? "image/gif" : null;
    if (!mimeType) {
      return NextResponse.json(
        { error: "Format non pris en charge. Utilise JPEG, PNG, WebP ou GIF." },
        { status: 415 }
      );
    }

    const base64 = bytes.toString("base64");
    const dataUri = `data:${mimeType};base64,${base64}`;

    // ✅ Upload vers Cloudinary avec optimisations
    const uploadResult = await new Promise<any>((resolve, reject) => {
      cloudinary.uploader.upload(
        dataUri,
        {
          folder: "lovelink", // Organise dans un dossier
          resource_type: "image",
          transformation: [
            { width: 1200, height: 1200, crop: "limit" }, // Max 1200x1200
            { quality: "auto:good" }, // Compression intelligente
            { fetch_format: "auto" }, // WebP auto si supporté
          ],
        },
        (error, result) => {
          if (error) reject(error);
          else resolve(result);
        }
      );
    });

    const duration = Date.now() - startTime;
    console.log(`[UPLOAD] ✅ Succès Cloudinary en ${duration}ms`);

    logApiCall({
      endpoint,
      method,
      statusCode: 200,
      durationMs: duration,
      userId,
      errorMessage: `✅ Upload Cloudinary : ${sizeInMB.toFixed(2)} MB → ${uploadResult.secure_url}`,
      userAgent,
      ipAddress,
    });

    return NextResponse.json({
      url: uploadResult.secure_url,
      display_url: uploadResult.secure_url,
      public_id: uploadResult.public_id,
      width: uploadResult.width,
      height: uploadResult.height,
    });
  } catch (error: any) {
    const duration = Date.now() - startTime;
    console.error(`[UPLOAD] ❌ Échec après ${duration}ms:`, error);

    const errorMessage = error?.message || String(error);

    logApiCall({
      endpoint,
      method,
      statusCode: 500,
      durationMs: duration,
      userId,
      errorMessage: `❌ Upload Cloudinary échoué : ${errorMessage}`,
      userAgent,
      ipAddress,
    });

    return NextResponse.json(
      {
        error: "Impossible d'envoyer la photo. Réessaie ou choisis une autre photo.",
        // Les détails du fournisseur restent dans les logs serveur.
      },
      { status: 500 }
    );
  }
}
