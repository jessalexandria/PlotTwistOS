# Plot Twist

Operating System

## Download and run

### 1. Install Node.js

Download and install the **LTS** version of [Node.js](https://nodejs.org/). You only need to do this once.

### 2. Download Plot Twist

At the top of this GitHub page, press the green **Code** button, then choose **Download ZIP**.

Open the downloaded ZIP file to unzip it. You should now have a folder called `plot-twist-main`.

### 3. Open a terminal in the folder

**Mac:** Open the **Terminal** app. Type `cd ` with a space after it, drag the `plot-twist-main` folder into the Terminal window, then press **Return**.

**Windows:** Open the `plot-twist-main` folder, right-click an empty area inside it, then choose **Open in Terminal**.

### 4. Install Plot Twist

Copy this into the terminal and press **Enter**:

```bash
npm install
```

This downloads Electron and everything else Plot Twist needs. It may take a few minutes the first time.

### 5. Run Plot Twist

When the installation has finished, run:

```bash
npm start
```

Plot Twist should now open.

Next time, you only need to open a terminal in the folder and run `npm start` again.

## Project structure

```text
src/
  main/       Electron main process, preload and native services
  renderer/   Interface, scripts, styles and vendor files
  assets/     Images
```
