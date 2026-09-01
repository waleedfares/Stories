import { onRequestOptions as handleOptions, onRequestPost as handlePost } from "../r2/upload"

export const onRequestOptions: PagesFunction = (context) => handleOptions(context)
export const onRequestPost: PagesFunction = (context) => handlePost(context)
