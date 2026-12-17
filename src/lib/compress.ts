import * as ImageManipulator from "expo-image-manipulator";
import { Image } from "react-native";

/** Longest side of a photo sent in a chat, in pixels. A phone camera shot is
 * 4000+ px; 1600 is sharp on any phone screen and about a tenth of the bytes. */
export const CHAT_IMAGE_MAX_SIDE = 1600;
const CHAT_IMAGE_QUALITY = 0.75;

const COMPRESSIBLE = new Set(["jpg", "jpeg", "png", "heic", "heif", "webp"]);

function sizeOf(uri: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    Image.getSize(
      uri,
      (width, height) => resolve({ width, height }),
      () => resolve(null)
    );
  });
}

/**
 * Shrinks a photo before it is uploaded: longest side at most 1600 px, JPEG at
 * quality 0.75. Anything that cannot be processed (GIFs, an unreadable file, a
 * module error) is sent as it was, never dropped. Returns the URI to upload.
 */
export async function compressChatImage(uri: string, extension: string): Promise<string> {
  if (!COMPRESSIBLE.has(extension)) return uri;
  try {
    const size = await sizeOf(uri);
    const longest = size ? Math.max(size.width, size.height) : 0;
    const actions =
      size && longest > CHAT_IMAGE_MAX_SIDE
        ? [
            {
              resize:
                size.width >= size.height
                  ? { width: CHAT_IMAGE_MAX_SIDE }
                  : { height: CHAT_IMAGE_MAX_SIDE },
            },
          ]
        : [];
    const result = await ImageManipulator.manipulateAsync(uri, actions, {
      compress: CHAT_IMAGE_QUALITY,
      format: ImageManipulator.SaveFormat.JPEG,
    });
    return result.uri;
  } catch {
    return uri;
  }
}
