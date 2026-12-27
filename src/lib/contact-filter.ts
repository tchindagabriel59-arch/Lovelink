// Anti-partage de contacts avant 30 messages (protection anti-arnaque)
const PHONE = /\+?\d(?:[\s.\-]?\d){7,}/;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
// Le nom du réseau doit être un mot entier suivi d'un identifiant
const HANDLE =
  /(?<![\p{L}\p{N}])(snap(chat)?|insta(gram)?|ig|whats ?app|wa|fb|facebook|telegram|tg|tiktok)(?![\p{L}\p{N}])\s*(?:[:=@]|c['’]est|est)\s*@?[\w.]{3,}/iu;

export const CONTACT_UNLOCK_AFTER = 30;

export function containsContact(text: string) {
  return PHONE.test(text) || EMAIL.test(text) || HANDLE.test(text);
}

/** Les photos et vocaux ne sont pas du texte : on valide seulement leur origine */
export function isValidMedia(content: string) {
  if (content.startsWith("[IMAGE]")) {
    return content.startsWith("[IMAGE]https://res.cloudinary.com/");
  }
  if (content.startsWith("[AUDIO]")) return content.startsWith("[AUDIO]data:audio/");
  return true;
}

export function isMedia(content: string) {
  return content.startsWith("[IMAGE]") || content.startsWith("[AUDIO]");
}
