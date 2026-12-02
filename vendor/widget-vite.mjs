import {widgetSandbox} from "@telegram/widget-sandbox/vite";
export function widgetBundles() {
  const {name,resolveId,load,handleHotUpdate}=widgetSandbox();
  return {name,resolveId,load,handleHotUpdate};
}
