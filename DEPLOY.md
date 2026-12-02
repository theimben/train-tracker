# Putting the train tracker online, for nothing

The app runs on a free Oracle Cloud VM. It needs a machine that stays on,
because it holds a Kafka connection open and keeps every running train in
memory, and Oracle's Always Free tier is the only remaining offer that gives
you a permanently running machine with real memory at no cost.

You need a card at sign-up for identity checking. Always Free resources are not
charged for.

## 1. Make the VM

In the Oracle Cloud console:

1. **Compute > Instances > Create instance.**
2. **Image:** Ubuntu 24.04 or Oracle Linux - the install script handles both.
   **Shape:** change it to **Ampere / VM.Standard.A1.Flex**,
   and set 1 OCPU and 6 GB of memory. That sits inside Always Free and is far
   more than this needs. Check the shape says **Always Free eligible**.
3. Save the SSH key it offers - you need it to log in.
4. Create it, and note the **public IP address**.

If Oracle says the Arm capacity is full in your region, try again later or pick
an AMD **VM.Standard.E2.1.Micro**, which is also Always Free but smaller. The
app fits in either.

## 2. Let traffic in

Two separate firewalls have to allow port 3000. The setup script does the one
inside the VM; this is the other:

1. In the console, open your instance, click its **subnet**, then its
   **security list**.
2. **Add ingress rule:** source `0.0.0.0/0`, IP protocol TCP, destination port
   `3000`.

## 3. Install the app

Log in over SSH. The username depends on the image: **`ubuntu`** for Ubuntu,
**`opc`** for Oracle Linux. If one is refused, try the other.

    ssh -i path\to\your-key.key ubuntu@YOUR_IP

Then run:

    curl -fsSL https://raw.githubusercontent.com/theimben/train-tracker/main/deploy/setup.sh | bash

That installs Node, fetches this repo, creates a service that starts on boot
and restarts if it crashes, opens the VM firewall, and sets up auto-updates.

## 4. Add your credentials and start it

    sudo nano /etc/train-tracker.env

Fill in the seven values from your Rail Data Marketplace subscription, the same
ones in your local `.env`. Then:

    sudo systemctl start train-tracker
    journalctl -u train-tracker -f

Open `http://YOUR_IP:3000` and the trains should appear over a minute or two.

## Deploying changes

Nothing to do. The VM checks GitHub every five minutes and restarts itself when
there is a new commit on `main`, so pushing is deploying.

To force it immediately:

    sudo /usr/local/bin/train-tracker-update

## Things worth knowing

- **Run one copy.** The marketplace gives a single consumer group, so once this
  is running on the VM, don't also run `start-live.cmd` at home. The two would
  split the trains between them.
- **It is public.** Anyone with the address can open it, and there is no login.
- **Attribution is a licence condition.** The map credits National Rail
  Enquiries and Network Rail in the panel. National Rail asks for the credit to
  follow their brand guidelines, which for a public site may mean the official
  "Powered by National Rail Enquiries" logo rather than plain text. Worth
  checking before you share the address widely.
- **Oracle reclaims idle VMs.** That applies to machines under about 20% use
  over seven days. This app is busy continuously, so it should not be at risk,
  but it is worth knowing why a free VM might disappear.
- **Memory.** Measured peak is about 680 MB with the whole network and a few
  thousand trains, against 6 GB on the VM.
- **Logs:** `journalctl -u train-tracker -f`. **Restart:**
  `sudo systemctl restart train-tracker`.

## Putting it behind a proper address

Optional, and free if you already have a domain on Cloudflare: point a subdomain
at the VM's IP with the orange cloud on, and you get HTTPS and the real IP
hidden. You would then also want to restrict port 3000 to Cloudflare's
addresses rather than the whole internet.
