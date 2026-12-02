import { Transformer } from '@parcel/plugin';
import { basename } from 'path';

export default new Transformer({
    transform({ asset }) {
        const manifest = JSON.parse(asset.getCode());
        const addFile = (file) => {
            // The raw JSON packager leaves paths alone. The namer rules emit these files at the extension root.
            asset.addURLDependency(file, { needsStableName: true });
            return basename(file);
        };

        delete manifest.$schema;
        for (const [size, file] of Object.entries(manifest.icons)) {
            manifest.icons[size] = addFile(file);
        }
        for (const script of manifest.content_scripts) {
            if (script.js) script.js = script.js.map(addFile);
            if (script.css) script.css = script.css.map(addFile);
        }
        manifest.background.service_worker = addFile(manifest.background.service_worker);
        manifest.background.scripts = manifest.background.scripts.map(addFile);
        manifest.options_ui.page = addFile(manifest.options_ui.page);

        asset.setCode(JSON.stringify(manifest, null, 2));
    },
});
