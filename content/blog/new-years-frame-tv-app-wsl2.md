---
title: "A New Year's Eve Countdown App for My Samsung Frame TV, Pushed from Windows 11 Through WSL 2"
date: "2026-12-31"
excerpt: "How I got a New Year's Eve countdown app onto a Samsung Frame TV from a Windows 11 PC, using Tizen tools in WSL 2."
tags: "Tizen, Samsung Frame, WSL, Windows, Home Lab"
cover: "/nye-frame-countdown.png"
---

On New Year's Eve, I wanted our living room TV to show a countdown to midnight over a live video feed from Times Square. The TV is a Samsung Frame, which runs Tizen, Samsung's operating system for its TVs. Tizen apps are just web apps, built from HTML (HyperText Markup Language), CSS (Cascading Style Sheets) and JavaScript, packaged and signed. Getting one onto a retail TV from a Windows 11 PC took some plumbing. I used AI (artificial intelligence) coding agents running on my PC to do most of the work. My job was to make the decisions, type the passwords, and check the TV.

![The New Year page: live Times Square feed, countdown to midnight, and the version badge in the corner.](/nye-frame-countdown.png)

## What the app does
- A countdown to midnight, a live Times Square feed, the local weather, and confetti when the clock hits 12.
- Remote control buttons: OK or Play toggles the sound, Up or Down makes the video full screen, and Left or Right switches to a regular home dashboard.
- The countdown fades away while the video plays, then comes back by itself for the last minute before midnight.

## Step 1: Putting the TV in Developer Mode
In the TV's Apps panel, you type a hidden code to open Developer Mode and enter the IP (Internet Protocol) address of the one computer allowed to talk to it. After a restart, the TV accepts development connections from that PC only. My TV sits on a different network segment than my PC, and it still worked as long as the PC could reach it.

## Step 2: Why WSL 2 instead of Windows
Samsung ships Tizen's command-line tools for Windows, but Windows 11 Smart App Control, a built-in feature that blocks apps it doesn't trust, refused to run the installer. So I put the same official Tizen 10.0 command-line tools into Ubuntu running on WSL 2 (Windows Subsystem for Linux, a real Linux environment built into Windows). From then on, all the TV work ran from that Linux shell on the Windows PC.

## Step 3: Connecting with sdb
`sdb` (Smart Development Bridge) is Tizen's version of Android's adb, the tool for talking to a device over the network. Running `sdb connect` against the TV's development port made the TV show up in `sdb devices` under its model number. The first try was refused until Developer Mode had the right PC address saved. From there, `sdb` read the TV's DUID (Device Unique ID), which is needed for the next step. It's stored in a private, locked-down file in Linux and never goes into code or chat.

## Step 4: Certificates, the hard part
A retail Samsung TV only installs an app that is signed twice:
- An **author certificate** proves who wrote the app.
- A **distributor certificate** from Samsung lists the exact TVs, by DUID, that may install it.

You make both in Tizen's Certificate Manager, with the Samsung Certificate Extension add-on, signed in to a Samsung account. I installed both into the WSL tools with Tizen's package manager.

Two things bit me:
- **A plain Tizen profile doesn't work.** One profile I made used Tizen's generic distributor certificate, which a retail TV rejects no matter what. The profile has to be created as Samsung, then TV, with the Frame's DUID added.
- **"Invalid password" with the right password.** The tools keep certificate passwords in the Linux keyring, the secure password store. WSL doesn't always start that keyring after a restart, so the tools couldn't unlock the certificates and reported the wrong error. I got past it by creating a fresh Samsung TV profile and typing the password myself in a window on the PC.

## Step 5: Package, install, launch
The rest is three commands:
- `tizen package -t wgt -s <profile>` builds and signs a `.wgt` file, a zip of the web app plus its `config.xml` settings file and signatures.
- `tizen install` copies it over `sdb` and installs it.
- `tizen run -p <app id>` launches it.

One surprise: the first package was named `New Year.wgt`. The TV's install service splits its command on spaces, so the space in the file name quietly broke the install with no useful error. Renaming it to `NewYear.wgt` fixed it.

## Step 6: The live feed showed a still picture
The app installed, but the TV showed the backup still image instead of live video. YouTube's player expects to be embedded in a page that has a web address. A packaged Tizen app loads from local files, so it has none, and the player never started. The fix was to run a small Python web server on the PC, open only on the private home network through Windows Firewall. The app's `config.xml` now points at that page, and the TV loads it like a browser would, where the video works normally. The tradeoff is that the PC has to stay on.

## Step 7: Remote control buttons
Tizen apps only get certain remote buttons if they ask for them with `tizen.tvinputdevice.registerKey`. Once registered, OK, Play, the arrows and the color keys became controls for sound, full screen and page switching.

## What I'd keep doing
- **Set limits up front.** The agents weren't allowed to touch firmware, service menus, the TV's Home button, startup settings, or Art Mode. Passwords, certificates and the DUID never went into the code or the chat.
- **Test on a computer first.** Every change was checked in a desktop browser before it went to the TV.
- **Put a version number on the screen.** The TV offered no usable screenshot over `sdb`, so a version badge in the corner was the only way to tell the new build from the old one.
- **Keep a person in the loop.** The agents wrote the code and ran the installs. I typed the passwords and was the eyes on the TV.

It went from idea to working app in one afternoon, in time for midnight.
