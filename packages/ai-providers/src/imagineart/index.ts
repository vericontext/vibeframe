export { ImagineArtProvider, imagineArtProvider, type ImagineArtImageModel, type ImagineArtVideoModel } from "./ImagineArtProvider.js";

import { defineProvider } from "../define-provider.js";

defineProvider({
  id: "imagineart",
  label: "ImagineArt",
  apiKey: "imagineart",
  kinds: ["image", "video"],
  resolverPriority: { image: 4, video: 6 },
  commandsUnlocked: ["generate image -p imagineart", "generate video -p imagineart"],
});
