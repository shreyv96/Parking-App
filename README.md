# Valet Parking

A mobile web app for the hotel valet team to track parked guest cars in the **VIP Garage** and **Regular Garage**. It replaces the shared Google Sheet. It runs entirely on **Firebase**, so there is no server to maintain:

| Part | Firebase service |
|---|---|
| Logins and staff approval | Firebase Authentication (email and password) plus Firestore security rules |
| Cars, history, team, spots | Cloud Firestore, which syncs every change to every phone in real time |
| Car photos | Compressed on the phone, then stored in Firestore |
| The website | Firebase Hosting (free, HTTPS included) |

Everything fits in Firebase's free **Spark** plan, so no card is needed.

## Features

- **VIP / Regular tabs**: each garage is a grid of numbered spots. Empty spots are hatched; occupied spots show the car photo, plate and guest.
- **Park**: tap an empty spot, take a photo, and fill in guest name, room, plate, car, departure date, who parked it, whether it was charged, and notes.
- **Check out**: tap an occupied spot, then press **Check out** twice (the second press confirms). The record and photo move to History.
- **Edit / move** a parked car to another free spot.
- **History**: search by name, plate, room or car; filter by dates, garage and status; export to CSV.
- **Real time**: when anyone parks, edits or checks out a car, every open phone updates within a second, with a pop-up saying who did it. A spot can never be double-booked.
- **Departure flags**: "Leaves today" and "Overdue" labels based on the departure date.

## Photo compression

Every photo is compressed **on the phone, before upload**:

- Full photo: at most 1280 px on the long side, JPEG, kept under about 160 KB. A typical 4–8 MB phone photo ends up around 100–150 KB.
- Thumbnail: at most 360 px, under about 18 KB. Thumbnails are used on the spot grid and in History, so those screens load fast.
- Photos are rotated correctly, and the form shows how much was saved (e.g. "Compressed 6.2 MB → 130 KB").
- Each phone caches photos after downloading them once.

The free plan's 1 GB of Firestore storage holds about 5,000–6,000 cars. When you need space, a manager can open **menu → Photo storage** to archive the full-size photos of cars checked out more than 3, 6 or 12 months ago. Thumbnails are kept, and cars still parked are never touched.

## Access control

- Nothing is readable without a signed-in, **approved** account. This is enforced by `firestore.rules` on Google's servers, not just in the app.
- Anyone can register, but they see a "waiting for approval" screen until a supervisor or manager approves them. The screen opens automatically once they're approved.
- **The first account created becomes the manager.** Create yours first.
- Roles:
  - **staff**: park, edit and check out cars, and view history.
  - **supervisor**: everything staff can do, plus approve, reject or disable staff accounts.
  - **manager**: everything supervisors can do, plus change roles, manage spots (menu → Manage parking spots) and archive old photos.
- Disabling someone locks them out instantly, even if the app is already open on their phone.
- History records can't be edited or deleted.
- "Forgot password?" sends a reset email.

The spots are created from the current sheet the first time the manager signs in: Regular 1, 3–8, 14, 312, 314 and VIP 1–11, 16, 18, HCP, with their notes.

---

## One-time setup in the Firebase console

In [console.firebase.google.com](https://console.firebase.google.com), open your project.

1. **Turn on logins.** Go to **Build → Authentication → Get started**. On the **Sign-in method** tab, choose **Email/Password**, switch it on, and click **Save**.
2. **Create the database.** Go to **Build → Firestore Database → Create database**.
   - Pick the location closest to the hotel. It can't be changed later.
   - Choose **production mode**. The app's own security rules replace the defaults when you deploy.
3. **Register the web app.** Click the gear icon, then **Project settings → General**. Under **Your apps**, click the **`</>`** (Web) icon, give it a nickname such as "Valet Parking", and click **Register app**.
4. **Copy the config.** Firebase shows a `firebaseConfig = { apiKey: ..., projectId: ..., ... }` block. Put these values into `public/firebase-config.js`, and put your project ID into `.firebaserc`. These values aren't secret; access is protected by login and the security rules.

## Deploying (publishing the app)

You need a computer with [Node.js](https://nodejs.org) (the LTS version) installed. In a terminal, inside this project folder:

```bash
npm install
```

```bash
npx firebase login
```

```bash
npm run deploy
```

`npm run deploy` builds the app and publishes the website plus the database security rules. The app is then live at **`https://YOUR-PROJECT-ID.web.app`**. Open it and **create your manager account first**.

Run `npm run deploy` again whenever the code changes.

On phones, staff can use **Share → Add to Home Screen** (iPhone) or **⋮ → Add to Home screen** (Android) so the app opens full screen like a normal app.

## Developing locally

`npm run dev` builds the app and starts the Firebase emulators (local login and database, no real data) at http://localhost:5000. It needs Java installed. While `firebase-config.js` is empty, a copy running on localhost automatically uses the emulators.

## Project layout

| Path | What it is |
|---|---|
| `src/app.js` | The app (screens, real-time sync, park, check out, history, team) |
| `src/photo.js` | Photo compression |
| `src/seed.js` | Initial parking spots from the old sheet |
| `public/` | What gets published; `public/app.js` is built from `src/` by `npm run build` |
| `public/firebase-config.js` | Your Firebase project settings |
| `firestore.rules` | Server-side security rules (who can read and write what) |
| `firebase.json` | Hosting and emulator settings |
