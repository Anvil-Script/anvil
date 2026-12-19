# Releasing Anvil

## Making a release

1. Set the new version in `package.json` and in `src/codegen.js` (`VERSION`).
2. Add a `## <version>` section to `CHANGELOG.md`. It becomes the release notes.
3. Commit, then push a tag:

   ```sh
   git tag -a v0.1.0010 -m "Anvil 0.1.0010"
   git push origin v0.1.0010
   ```

`.github/workflows/release.yml` then runs:

- **Tests** on Linux.
- **Builds** of:
  - `anvil-linux-x86_64.tar.gz` and `anvil-lang.tar.gz` on Linux;
  - `anvil-macos-universal.dmg` (and the `.zip` the updater uses) on macOS;
  - `anvil-windows-x86_64-setup.exe` on Windows.

  The macOS and Windows builds run the test suite again on the packaged copy.
- **Publishing** of all the files with `SHA256SUMS`.

The website's download links and Anvil's updater always point to the latest release, so nothing else needs changing.

A pull request that changes the installers builds them too, without publishing. Its workflow run keeps the files as artifacts for a week, so you can try them first.

## Signing the macOS app

Without signing, the release workflow signs the app "ad hoc". That app runs, but macOS refuses to open it after a download until the user allows it: they right-click it and choose Open, or open System Settings → Privacy & Security and click Open Anyway.

To make the app open normally, sign it with a Developer ID certificate and have Apple notarize it. You need an Apple Developer Program membership. A Mac is not needed: these steps work from Linux.

### 1. A Developer ID Application certificate

Make a key and a certificate request:

```sh
openssl genrsa -out developer-id.key 2048
openssl req -new -key developer-id.key -out developer-id.csr \
  -subj "/emailAddress=you@example.com/CN=Ionescu Teofil-Mihai/C=RO"
```

Then:

1. On [developer.apple.com](https://developer.apple.com/account/resources/certificates/list), go to Certificates, choose **+**, then **Developer ID Application**, and upload `developer-id.csr`.
2. Download the certificate (`developerID_application.cer`).
3. Pack it with the key and Apple's intermediate certificate into a `.p12` file:

```sh
curl -fsSLO https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer
openssl x509 -inform DER -in developerID_application.cer -out developer-id.pem
openssl x509 -inform DER -in DeveloperIDG2CA.cer -out developer-id-ca.pem
openssl pkcs12 -export -legacy -inkey developer-id.key -in developer-id.pem \
  -certfile developer-id-ca.pem -out developer-id.p12 -passout pass:CHOOSE-A-PASSWORD
openssl x509 -in developer-id.pem -noout -subject   # shows the identity name
```

The identity name looks like `Developer ID Application: Ionescu Teofil-Mihai (ABCDE12345)`.

### 2. An API key for notarization

1. In [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api), go to Users and Access → Integrations → App Store Connect API.
2. Create a key with the **Developer** role.
3. Download `AuthKey_<KEY ID>.p8`. It can only be downloaded once.
4. Note the Key ID and the Issuer ID shown on that page.

### 3. Repository secrets

```sh
repo=Anvil-Script/anvil
base64 -w0 developer-id.p12 | gh secret set MACOS_CERTIFICATE -R $repo
gh secret set MACOS_CERTIFICATE_PASSWORD -R $repo --body 'CHOOSE-A-PASSWORD'
gh secret set MACOS_SIGN_IDENTITY -R $repo --body 'Developer ID Application: Ionescu Teofil-Mihai (ABCDE12345)'
base64 -w0 AuthKey_KEYID.p8 | gh secret set APPLE_API_KEY -R $repo
gh secret set APPLE_API_KEY_ID -R $repo --body 'KEYID'
gh secret set APPLE_API_ISSUER -R $repo --body 'ISSUER-ID'
```

From the next release on, the workflow signs the app and Node.js with the hardened runtime, sends them to Apple for notarization, and staples the result to the app and the disk image.

Keep `developer-id.key`, `developer-id.p12` and the `.p8` file somewhere safe and out of the repository.

## The Mac App Store

The App Store version would need more than signing:

- **A sandboxed build.** Apple requires App Store apps to run in a sandbox.
- **A C compiler inside the app.** A sandboxed app can't rely on the Command Line Tools.
- **No built-in updater.** The App Store delivers the updates.

Apple's review guideline 2.5.2 also limits apps that download or run code, so approval is not certain. The notarized download above comes first; the App Store build can follow once it works.

## Signing the Windows installer

The Windows installer is not signed yet. When users run it, Windows SmartScreen may warn about an unknown publisher; they can choose More info → Run anyway.

Signing needs a code-signing certificate, for example from Microsoft's Azure Trusted Signing or a certificate authority. Once you have one, signing `Anvil IDE.exe` and the installer can be added to `desktop/windows/build.sh`.
