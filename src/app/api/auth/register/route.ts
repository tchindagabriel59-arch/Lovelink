import { NextRequest, NextResponse, after } from "next/server";
import { countEvents, recordEvent } from "@/lib/rate-limit";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { createToken } from "@/lib/auth";
import { sendWelcomeEmail } from "@/lib/emails";
import { sendMetaEvent, getClientIp, generateEventId } from "@/lib/meta-capi";
import { 
  generateUniqueReferralCode, 
  findUserByReferralCode, 
  applyReferralReward 
} from "@/lib/referral";
import { logApiCall } from "@/lib/api-logger";

function getDefaultPrefGender(userGender: string): "male" | "female" | "non_binary" | "other" | null {
  switch (userGender) {
    case "male":
      return "female";
    case "female":
      return "male";
    default:
      return null;
  }
}

function calculateAge(birthDate: string): number {
  const today = new Date();
  const birth = new Date(birthDate);
  let age = today.getFullYear() - birth.getFullYear();
  const m = today.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--;
  return age;
}

export async function POST(req: NextRequest) {
  const startTime = Date.now();
  const endpoint = "/api/auth/register";
  const method = "POST";
  const userAgent = req.headers.get("user-agent") || undefined;
  const ipAddress =
    req.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
    req.headers.get("x-real-ip") ||
    undefined;

  try {
    // Anti faux comptes : 5 inscriptions réussies par heure et 20 par jour et par IP.
    // Limites larges : les opérateurs mobiles partagent leurs adresses.
    if (ipAddress) {
      const filter = { ipAddress: ipAddress.slice(0, 45), tag: "register_ok" };
      const [lastHour, lastDay] = await Promise.all([
        countEvents(endpoint, new Date(Date.now() - 60 * 60 * 1000), filter),
        countEvents(endpoint, new Date(Date.now() - 24 * 60 * 60 * 1000), filter),
      ]);
      if (lastHour >= 5 || lastDay >= 20) {
        return NextResponse.json(
          { error: "Trop d'inscriptions depuis cette connexion. Réessaie plus tard ou contacte le support." },
          { status: 429 }
        );
      }
    }

    const body = await req.json();
    const { 
      email: rawEmail, 
      phone: rawPhone,
      identifier,
      password, 
      firstName, 
      lastName, 
      birthDate, 
      gender, 
      lookingFor,
      city,
      country,
      occupation,
      maritalStatus,
      discoverySource,
      photoUrl,
      eventId: clientEventId,
      referralCode: providedReferralCode,
    } = body;

    // 1. Identification de l'identifiant (Email ou Numéro de téléphone)
    const inputIdentifier = (rawEmail || rawPhone || identifier || "").trim();

    if (!inputIdentifier || !password || !firstName || !birthDate || !gender) {
      logApiCall({
        endpoint,
        method,
        statusCode: 400,
        durationMs: Date.now() - startTime,
        errorMessage: "Champs requis manquants",
        userAgent,
        ipAddress,
      });

      return NextResponse.json(
        { error: "Tous les champs obligatoires sont requis" },
        { status: 400 }
      );
    }

    const isEmail = inputIdentifier.includes("@");
    let finalEmail = "";
    let finalPhone = "";

    if (isEmail) {
      finalEmail = inputIdentifier.toLowerCase().trim();
    } else {
      const cleanPhoneDigits = inputIdentifier.replace(/[\s\-\+\(\)]/g, "");
      finalPhone = cleanPhoneDigits.startsWith("237") ? cleanPhoneDigits : `237${cleanPhoneDigits}`;
      // Format d'e-mail interne dérivé du numéro de téléphone
      finalEmail = `phone_${cleanPhoneDigits}@phone.lovelink237.com`;
    }

    if (String(password).length < 6) {
      return NextResponse.json(
        { error: "Le mot de passe doit contenir au moins 6 caractères" },
        { status: 400 }
      );
    }

    if (Number.isNaN(new Date(birthDate).getTime()) || calculateAge(birthDate) < 18) {
      return NextResponse.json(
        { error: "Vous devez avoir au moins 18 ans" },
        { status: 400 }
      );
    }

    const validGenders = ["male", "female", "non_binary", "other"];
    if (!validGenders.includes(gender)) {
      return NextResponse.json({ error: "Genre invalide" }, { status: 400 });
    }

    // 2. Vérification des doublons via l'email (réel ou dérivé du numéro)
    const existing = await db
      .select()
      .from(users)
      .where(eq(users.email, finalEmail))
      .limit(1);

    if (existing.length > 0) {
      logApiCall({
        endpoint,
        method,
        statusCode: 409,
        durationMs: Date.now() - startTime,
        errorMessage: isEmail ? `Email déjà utilisé : ${finalEmail}` : `Téléphone déjà utilisé : ${finalPhone}`,
        userAgent,
        ipAddress,
      });

      return NextResponse.json(
        { error: isEmail ? "Cet email est déjà utilisé" : "Ce numéro de téléphone est déjà utilisé" },
        { status: 409 }
      );
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const defaultPrefGender = getDefaultPrefGender(gender);
    const newReferralCode = await generateUniqueReferralCode(firstName);

    let referrer = null;
    if (providedReferralCode && providedReferralCode.trim() !== "") {
      referrer = await findUserByReferralCode(providedReferralCode);
    }

    const validLookingFor = ["relationship", "friendship", "casual", "marriage"] as const;
    const safeLookingFor = validLookingFor.includes(lookingFor) ? lookingFor : "relationship";

    // 3. Insertion de l'utilisateur
    const [newUser] = await db
      .insert(users)
      .values({
        email: finalEmail,
        passwordHash,
        firstName: firstName.trim(),
        lastName: (lastName || "").trim(),
        birthDate,
        gender,
        lookingFor: safeLookingFor,
        city: city?.trim() || "",
        country: country?.trim() || "Cameroun",
        occupation: occupation?.trim() || "",
        maritalStatus: maritalStatus?.trim() || "",
        discoverySource: discoverySource?.trim() || "",
        photoUrl: photoUrl || "",
        prefGender: defaultPrefGender,
        prefAgeMin: 18,
        prefAgeMax: 99,
        referralCode: newReferralCode,
        referredBy: referrer?.id || null,
      } as any)
      .returning();

    await recordEvent(endpoint, 200, { userId: newUser.id, ipAddress, tag: "register_ok" });

    const token = await createToken(newUser.id);

    if (referrer) {
      const referrerId = referrer.id;
      after(async () => {
        await applyReferralReward(referrerId, newUser.id);
      });
    }

    // Envoyer l'email de bienvenue seulement aux vrais emails
    if (isEmail && !finalEmail.includes("@phone.lovelink237.com")) {
      after(async () => {
        await sendWelcomeEmail(finalEmail, firstName);
      });
    }

    // 4. 🚀 META CAPI : Envoi d'événement enrichi avec tous les paramètres demandés par Meta
    const metaEventId = clientEventId || generateEventId();
    
    try {
      const clientIp = getClientIp(req as any);
      const capiUserAgent = req.headers.get('user-agent') || undefined;
      const fbp = req.cookies.get('_fbp')?.value;
      const fbc = req.cookies.get('_fbc')?.value;
      const referer = req.headers.get('referer');
      const eventSourceUrl = referer || `${process.env.NEXT_PUBLIC_SITE_URL || 'https://lovelink237.com'}/register`;

      // Détection du code pays ISO (2 lettres)
      const userCountry = country && (country.toLowerCase().includes("sénégal") || country.toLowerCase().includes("senegal") || country.toLowerCase() === "sn") ? "sn" : "cm";

      await sendMetaEvent({
        eventName: 'CompleteRegistration',
        eventId: metaEventId,
        eventSourceUrl,
        userData: {
          email: isEmail ? finalEmail : undefined,
          phone: !isEmail ? finalPhone : (rawPhone || inputIdentifier), // 👈 Numéro de téléphone pour le matching !
          firstName,
          lastName,
          city: city?.trim() || undefined, // 👈 Ville pour le matching !
          country: userCountry, // 👈 Code Pays (sn/cm) pour le matching !
          gender, // 👈 Genre pour le matching !
          birthDate, // 👈 Date de naissance pour le matching !
          clientIpAddress: clientIp,
          clientUserAgent: capiUserAgent,
          fbp,
          fbc,
        },
        customData: {
          content_name: 'Inscription LoveLink',
          currency: "USD", 
          value: 1.00      
        }
      });
    } catch (capiError) {
      console.error("[Meta CAPI] Erreur CompleteRegistration:", capiError);
    }

    const response = NextResponse.json({
      user: {
        id: newUser.id,
        email: newUser.email,
        firstName: newUser.firstName,
        lastName: newUser.lastName,
        referralCode: newUser.referralCode,
      },
      metaEventId,
      referralApplied: !!referrer,
    });

    // Cookie d'authentification valide 1 an
    response.cookies.set("auth_token", token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 365,
      path: "/",
    });

    logApiCall({
      endpoint,
      method,
      statusCode: 200,
      durationMs: Date.now() - startTime,
      userId: newUser.id,
      errorMessage: referrer 
        ? `Inscription OK (${isEmail ? "Email" : "Téléphone"}, parrainage: ${providedReferralCode})` 
        : `Inscription OK (${isEmail ? "Email" : "Téléphone"})`,
      userAgent,
      ipAddress,
    });

    return response;
  } catch (error) {
    console.error("Registration error:", error);
    const errorMessage = error instanceof Error ? error.message : String(error);

    logApiCall({
      endpoint,
      method,
      statusCode: 500,
      durationMs: Date.now() - startTime,
      errorMessage,
      userAgent,
      ipAddress,
    });

    return NextResponse.json(
      { error: "Erreur lors de l'inscription" },
      { status: 500 }
    );
  }
}
