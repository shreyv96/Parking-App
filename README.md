# Valet Parking

A mobile-first web app for the hotel valet team to track parked guest cars in the **VIP Garage** and **Regular Garage**. It replaces the shared Google Sheet.

## What it does

- **VIP / Regular tabs**: each garage is shown as a grid of numbered spots. An empty spot is drawn hatched; an occupied spot shows the photo of the car with its plate and guest name.
- **Park a car**: tap an empty spot, take a photo, and fill in guest name, room, plate, car, departure date, who parked it, whether it was charged, and notes.
- **Check out**: tap an occupied spot, then press **Check out** twice (the second press confirms). The record and photo move to History.
- **Edit / move**: correct the details or move the car to another free spot.
- **History tab**: a table with search (name, plate, room, car, spot), date range, garage and status filters, plus CSV export.
- **Real-time sync**: every open phone updates instantly when anyone parks, edits or checks out a car (Server-Sent Events). The "Live" dot in the header shows the connection.
- **Departure flags**: spots are marked "Leaves today" or "Overdue" based on the departure date.

## Access control

- Nothing is public: every page of data and every photo requires a signed-in, **approved** team member.
- Anyone can register, but they cannot sign in until a **supervisor or manager** approves them (menu → Team & approvals). A badge shows how many requests are waiting.
- **The first account created becomes the manager.** Create yours first.
- Roles:
  - **staff**: park, edit and check out cars, and view history.
  - **supervisor**: everything staff can do, plus approve, reject or disable staff accounts.
  - **manager**: everything supervisors can do, plus change roles and add, rename or remove parking spots (menu → Manage parking spots).

The spots are pre-loaded from the current sheet (Regular: 1, 3–8, 14, 312, 314; VIP: 1–11, 16, 18, HCP) along with their notes, such as "Narrow lot", "Bakery key" and "General Manager".

## Running it

Requires Node.js 22.13 or newer. There are no other services; data is stored in SQLite and photos on disk.

```bash
npm install
npm start            # http://localhost:3000
```

Environment variables:

| Variable   | Default   | Purpose                                  |
|------------|-----------|------------------------------------------|
| `PORT`     | `3000`    | HTTP port                                |
| `DATA_DIR` | `./data`  | Where the database and car photos live   |

With Docker:

```bash
docker build -t valet-parking .
docker run -d -p 3000:3000 -v valet-data:/data --restart unless-stopped valet-parking
```

### Hosting notes

- Host it somewhere with a **persistent disk**, because the database and photos live in `DATA_DIR`. Good options are a small VPS, Railway or Fly.io with a volume, Render with a disk, or a PC at the hotel.
- Put it behind **HTTPS** (most hosts do this for you). Session cookies are marked Secure when served over HTTPS.
- Back up `DATA_DIR` regularly.
- On phones, use **Share → Add to Home Screen** so it opens like an app.
