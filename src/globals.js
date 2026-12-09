// The app code (app.jsx) was written for CDN <script> tags and uses these as plain
// globals. They now come from npm packages; this file installs them on `window`
// BEFORE app.jsx runs (main.jsx imports it first).
import React from "react";
import ReactDOMBase from "react-dom";
import ReactDOMClient from "react-dom/client";
import firebase from "firebase/compat/app";
import "firebase/compat/auth";
import * as pdfjsNs from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import * as pakoNs from "pako";
import Tesseract from "tesseract.js";
import localforage from "localforage";
import { appStorage } from "./appStorage.js";
// Native app (Capacitor) bridges. On the plain website these are inert; app.jsx only
// touches them when it runs inside the Android/iOS app (see isNativeApp() there).
import { Capacitor } from "@capacitor/core";
import { PushNotifications } from "@capacitor/push-notifications";
import { FirebaseAuthentication } from "@capacitor-firebase/authentication";

const pdfjsLib = pdfjsNs.getDocument ? pdfjsNs : pdfjsNs.default;
const pako = pakoNs.deflate ? pakoNs : pakoNs.default;

window.React = React;
window.ReactDOM = { ...ReactDOMBase, ...ReactDOMClient };
window.firebase = firebase;
window.pdfjsLib = pdfjsLib;
window.__PDF_WORKER_URL__ = pdfWorkerUrl; // read by app.jsx when it sets pdf.js's worker
window.pako = pako;
window.Tesseract = Tesseract;
window.localforage = localforage;
window.appStorage = appStorage;
window.Capacitor = window.Capacitor || Capacitor;
window.CapPushNotifications = PushNotifications;
window.CapFirebaseAuth = FirebaseAuthentication;
