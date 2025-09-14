// script.js - Multi-file processing + robust high-res export
(() => {
    const fileInput = document.getElementById("fileInput");
    const detectBtn = document.getElementById("detectBtn");
    const generateBtn = document.getElementById("generateBtn");
    const resetBtn = document.getElementById("resetBtn");
    const logEl = document.getElementById("log");
    const outCanvas = document.getElementById("outCanvas");
    const slideSizeSelect = document.getElementById("slideSizeSelect");
    const previewContainer = document.getElementById("previewContainer");

    let cvReady = false;
    let uploadedFiles = [];         // File objects selected
    let processedSlides = [];       // { dataUrl, w, h, filename }

    // Tunables
    const MAX_CANVAS_DIM = 8192;    // cap to avoid browser limits
    const DETECT_DIM = 1024;        // detection scale (fast)
    const UPSCALE_FACTOR = 1.6;     // increase output size relative to detected region (1.0..2.0)
    const SHARPEN_WEIGHT = 1.3;     // 1.0 = no sharpen, >1.0 sharpen

    function log(msg) { console.log(msg); logEl.innerText = msg; }
    function updateButtons() {
        detectBtn.disabled = !(cvReady && uploadedFiles.length > 0);
        generateBtn.disabled = processedSlides.length === 0;
    }

    // OpenCV initialization: attach onRuntimeInitialized if available, otherwise poll
    function initOpenCvReady() {
        if (typeof cv !== "undefined") {
            if (cv['onRuntimeInitialized']) {
                cv['onRuntimeInitialized'] = () => {
                    cvReady = true;
                    log("OpenCV ready. Choose images.");
                    updateButtons();
                };
            } else {
                // fallback poll
                const poll = setInterval(() => {
                    if (typeof cv !== "undefined" && cv && cv.imread) {
                        clearInterval(poll);
                        cvReady = true;
                        log("OpenCV ready (polled). Choose images.");
                        updateButtons();
                    }
                }, 200);
            }
        } else {
            setTimeout(initOpenCvReady, 200);
        }
    }
    initOpenCvReady();

    // Utility: read File into Image element
    function fileToImage(file) {
        return new Promise((res, rej) => {
            const reader = new FileReader();
            reader.onload = (ev) => {
                const img = new Image();
                img.onload = () => res(img);
                img.onerror = (e) => rej(e);
                img.src = ev.target.result;
            };
            reader.onerror = rej;
            reader.readAsDataURL(file);
        });
    }

    // Utility: draw Image to offscreen canvas and return that canvas
    function imageToCanvas(img) {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, c.width, c.height);
        return c;
    }

    // Convert cv.Mat to PNG dataURL (uses a temp canvas)
    function matToPNGDataUrl(mat) {
        const tmp = document.createElement('canvas');
        tmp.width = mat.cols;
        tmp.height = mat.rows;
        try {
            cv.imshow(tmp, mat);
        } catch (e) {
            console.error("cv.imshow failed:", e);
            return null;
        }
        return tmp.toDataURL('image/png');
    }

    // Order quad points -> [tl,tr,br,bl]
    function orderQuad(pts) {
        const sums = pts.map(p => p.x + p.y);
        const diffs = pts.map(p => p.y - p.x);
        const tl = pts[sums.indexOf(Math.min(...sums))];
        const br = pts[sums.indexOf(Math.max(...sums))];
        const tr = pts[diffs.indexOf(Math.min(...diffs))];
        const bl = pts[diffs.indexOf(Math.max(...diffs))];
        return [tl, tr, br, bl];
    }

    // Main processing of a single file -> returns {dataUrl, w, h, filename}
    async function processFile(file, index, total) {
        try {
            log(`Processing ${index+1}/${total}: ${file.name} (loading)...`);
            const img = await fileToImage(file);
            const canvas = imageToCanvas(img);
            const origMat = cv.imread(canvas); // full-resolution source
            console.log(`origMat ${origMat.cols}x${origMat.rows}`);

            // 1) prepare scaled detection mat
            let detectMat = origMat.clone();
            let scale = Math.max(1, Math.max(detectMat.cols / DETECT_DIM, detectMat.rows / DETECT_DIM));
            if (scale > 1) {
                const dsize = new cv.Size(Math.round(detectMat.cols / scale), Math.round(detectMat.rows / scale));
                const tmp = new cv.Mat();
                cv.resize(detectMat, tmp, dsize, 0, 0, cv.INTER_AREA);
                detectMat.delete();
                detectMat = tmp;
            }
            console.log('detectMat', detectMat.cols, 'x', detectMat.rows, 'scale', scale);

            // 2) detect edges & contours
            const gray = new cv.Mat();
            cv.cvtColor(detectMat, gray, cv.COLOR_RGBA2GRAY, 0);
            cv.GaussianBlur(gray, gray, new cv.Size(5,5), 0);
            const edged = new cv.Mat();
            cv.Canny(gray, edged, 50, 150);

            const contours = new cv.MatVector();
            const hierarchy = new cv.Mat();
            cv.findContours(edged, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

            // find best 4-point contour
            let bestQuad = null, maxArea = 0;
            for (let i = 0; i < contours.size(); i++) {
                const cnt = contours.get(i);
                const peri = cv.arcLength(cnt, true);
                const approx = new cv.Mat();
                cv.approxPolyDP(cnt, approx, 0.02 * peri, true);
                if (approx.rows === 4) {
                    const a = Math.abs(cv.contourArea(approx));
                    if (a > maxArea) {
                        maxArea = a;
                        if (bestQuad) bestQuad.delete();
                        bestQuad = approx.clone();
                    }
                }
                approx.delete(); cnt.delete();
            }

            // prepare export size / dst dims
            const { w: targetW, h: targetH } = (() => {
                const [w,h] = slideSizeSelect.value.split('x').map(n=>parseInt(n,10));
                return { w, h };
            })();
            const aspect = targetW / targetH;

            let exportMat = null;
            let exportW = 0, exportH = 0;

            if (!bestQuad) {
                // fallback: use full image scaled so width >= targetW (and keep aspect)
                log(`No quad detected for ${file.name} — using full image fallback.`);
                exportW = Math.max(origMat.cols, targetW);
                exportH = Math.round(exportW / aspect);
                if (exportH < targetH) { exportH = targetH; exportW = Math.round(exportH * aspect); }

                // cap to MAX_CANVAS_DIM if necessary
                if (Math.max(exportW, exportH) > MAX_CANVAS_DIM) {
                    const scaleCap = MAX_CANVAS_DIM / Math.max(exportW, exportH);
                    exportW = Math.round(exportW * scaleCap);
                    exportH = Math.round(exportH * scaleCap);
                    console.warn('Capped export size to', exportW, 'x', exportH);
                }
                exportMat = new cv.Mat();
                cv.resize(origMat, exportMat, new cv.Size(exportW, exportH), 0, 0, cv.INTER_CUBIC);

            } else {
                // map contour points back to original coordinates
                const pts = [];
                for (let i=0;i<4;i++){
                    const xi = bestQuad.intPtr(i,0)[0];
                    const yi = bestQuad.intPtr(i,0)[1];
                    pts.push({ x: xi * scale, y: yi * scale });
                }
                const ordered = orderQuad(pts);

                // detected quad width estimate
                const widthA = Math.hypot(ordered[1].x - ordered[0].x, ordered[1].y - ordered[0].y);
                const widthB = Math.hypot(ordered[2].x - ordered[3].x, ordered[2].y - ordered[3].y);
                const detectedWidth = Math.max(widthA, widthB);

                exportW = Math.max(Math.round(detectedWidth * UPSCALE_FACTOR), targetW);
                exportH = Math.round(exportW / aspect);
                if (exportH < targetH) { exportH = targetH; exportW = Math.round(exportH * aspect); }

                // cap to MAX_CANVAS_DIM
                if (Math.max(exportW, exportH) > MAX_CANVAS_DIM) {
                    const scaleCap = MAX_CANVAS_DIM / Math.max(exportW, exportH);
                    exportW = Math.round(exportW * scaleCap);
                    exportH = Math.round(exportH * scaleCap);
                    console.warn('Capped export size to', exportW, 'x', exportH);
                }

                // create perspective transform mats
                const srcPts = cv.matFromArray(4,1,cv.CV_32FC2, [
                    ordered[0].x, ordered[0].y,
                    ordered[1].x, ordered[1].y,
                    ordered[2].x, ordered[2].y,
                    ordered[3].x, ordered[3].y
                ]);
                const dstPts = cv.matFromArray(4,1,cv.CV_32FC2, [
                    0,0, exportW,0, exportW,exportH, 0,exportH
                ]);
                const M = cv.getPerspectiveTransform(srcPts, dstPts);
                exportMat = new cv.Mat();
                cv.warpPerspective(origMat, exportMat, M, new cv.Size(exportW, exportH), cv.INTER_LANCZOS4, cv.BORDER_CONSTANT, new cv.Scalar());

                // cleanup transform mats
                srcPts.delete(); dstPts.delete(); M.delete();
            }

            // optional sharpening (unsharp-like)
            try {
                const blur = new cv.Mat();
                cv.GaussianBlur(exportMat, blur, new cv.Size(0,0), Math.max(1, Math.min(3, exportW/2000)));
                cv.addWeighted(exportMat, SHARPEN_WEIGHT, blur, 1 - SHARPEN_WEIGHT, 0, exportMat);
                blur.delete();
            } catch(e) {
                console.warn("Sharpen step failed:", e);
            }

            // Prepare preview (reduced) and show in outCanvas
            const previewMaxW = 900;
            const previewScale = Math.min(1, previewMaxW / exportW);
            const previewW = Math.max(200, Math.round(exportW * previewScale));
            const previewH = Math.round(exportH * (previewW / exportW));
            const previewMat = new cv.Mat();
            cv.resize(exportMat, previewMat, new cv.Size(previewW, previewH), 0, 0, cv.INTER_AREA);
            outCanvas.width = previewMat.cols;
            outCanvas.height = previewMat.rows;
            cv.imshow(outCanvas, previewMat);

            // Convert exportMat -> PNG DataURL (high-res)
            const dataUrl = matToPNGDataUrl(exportMat);
            if (!dataUrl) {
                throw new Error("Failed to convert export image to dataURL (browser canvas may be too large).");
            }

            // store processed slide
            processedSlidesPush({ dataUrl, w: exportW, h: exportH, filename: file.name });

            // show thumbnail
            const thumb = document.createElement('img');
            thumb.src = dataUrl;
            thumb.title = file.name;
            previewContainer.appendChild(thumb);

            // cleanup
            previewMat.delete();
            exportMat.delete();
            detectMat.delete();
            origMat.delete();
            gray.delete();
            edged.delete();
            contours.delete();
            hierarchy.delete();
            if (bestQuad) bestQuad.delete();

            log(`Processed ${index+1}/${total}: ${file.name} → ${exportW}x${exportH}`);
        } catch (err) {
            console.error("processFile error:", err);
            log("Error processing file: " + (err && err.message ? err.message : err));
        }
    }

    function processedSlidesPush(obj) {
        processedSlides.push(obj);
        updateButtons();
    }

    // File input selection handler (store files; wait for Detect click)
    fileInput.addEventListener('change', (e) => {
        uploadedFiles = Array.from(e.target.files || []);
        previewContainer.innerHTML = '';
        processedSlides = [];
        outCanvas.width = outCanvas.height = 0;
        if (uploadedFiles.length > 0) {
            log(`${uploadedFiles.length} files selected. Click Detect & Crop to process them.`);
        } else {
            log('No files selected.');
        }
        updateButtons();
    });

    // Detect button: process all files sequentially
    detectBtn.addEventListener('click', async () => {
        if (!cvReady) { log("OpenCV not ready."); return; }
        if (!uploadedFiles || uploadedFiles.length === 0) { log("No files selected."); return; }

        processedSlides = [];
        previewContainer.innerHTML = '';
        outCanvas.width = outCanvas.height = 0;

        for (let i = 0; i < uploadedFiles.length; i++) {
            await processFile(uploadedFiles[i], i, uploadedFiles.length);
        }
        log(`All files processed: ${processedSlides.length} slides ready.`);
        updateButtons();
    });

    // Generate PPT using processedSlides
    generateBtn.addEventListener('click', async () => {
        if (processedSlides.length === 0) { log("No processed slides to export."); return; }

        try {
            log(`Generating PPT with ${processedSlides.length} slides...`);
            const pptx = new PptxGenJS();
            const [w,h] = slideSizeSelect.value.split('x').map(n=>parseInt(n,10));
            const DPI = 96;
            const inchW = w / DPI;
            const inchH = h / DPI;
            pptx.defineLayout({ name: "CUSTOM", width: inchW, height: inchH });
            pptx.layout = "CUSTOM";

            for (let i = 0; i < processedSlides.length; i++) {
                const s = processedSlides[i];
                const slide = pptx.addSlide();
                slide.addImage({ data: s.dataUrl, x:0, y:0, w: inchW, h: inchH });
            }

            // Ask user for a file name
            let fileName = prompt("Enter a name for your PPT file:", "slides-export.pptx");

// If user cancels or leaves blank, fall back to default
            if (!fileName || !fileName.trim()) {
                fileName = "slides-export.pptx";
            }

// Ensure it ends with .pptx
            if (!fileName.toLowerCase().endsWith(".pptx")) {
                fileName += ".pptx";
            }

            await pptx.writeFile({ fileName });
            log(`PPT generated and downloaded: ${fileName}`);

        } catch (err) {
            console.error("PPT gen error:", err);
            log("Error generating PPT: " + (err && err.message ? err.message : err));
        }
    });

    // Reset button clears everything (files + processed)
    resetBtn.addEventListener('click', () => {
        fileInput.value = "";
        uploadedFiles = [];
        processedSlides = [];
        previewContainer.innerHTML = "";
        outCanvas.width = outCanvas.height = 0;
        log("Reset complete.");
        updateButtons();
    });

    // initial state
    updateButtons();
})();
