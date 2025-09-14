# PPT Snapper (PPT Maker)

A desktop app to **detect and crop presentation slides from screenshots/photos** and export them into a PowerPoint file (.pptx).

Built with:
- **HTML, CSS, JavaScript (OpenCV.js + PptxGenJS)**
- **Electron.js** (to package as a desktop `.exe`)

---

## 🚀 Features
- Upload one or multiple images (screenshots or photos of slides).
- Detects slide borders and corrects perspective (trapezoid → rectangle).
- Exports cropped slides into a PPTX with correct **16:9** or **4:3** ratio.
- Lets user **name the PPT file** before download.
- Runs as a **standalone Windows `.exe`** or in browser.

---

## 🖥️ How to Run Locally

### 1. Clone repo
```bash
git clone https://github.com/<your-username>/ppt-maker.git
cd ppt-maker
