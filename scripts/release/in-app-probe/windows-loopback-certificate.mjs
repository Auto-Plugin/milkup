import { X509Certificate, generateKeyPairSync } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

// Test-only. The CA and leaf private keys never enter argv, files, or an OS store.
const certificateCommand = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
public static class EphemeralLoopbackCertificate {
 public static string Create(string json) {
  var keys=JsonSerializer.Deserialize<string[]>(json);
  if (keys is null || keys.Length != 2) throw new ArgumentException("Need independent root and leaf keys");
  using var rootKey=RSA.Create();
  using var leafKey=RSA.Create();
  rootKey.ImportFromPem(keys[0]);
  leafKey.ImportFromPem(keys[1]);
  if (rootKey.ExportRSAPublicKey().AsSpan().SequenceEqual(leafKey.ExportRSAPublicKey())) throw new ArgumentException("Separate root and leaf keys required");
  var now=DateTimeOffset.UtcNow;
  var rootRequest=new CertificateRequest("CN=Milkup ephemeral update fixture root",rootKey,HashAlgorithmName.SHA256,RSASignaturePadding.Pkcs1);
  rootRequest.CertificateExtensions.Add(new X509BasicConstraintsExtension(true,true,0,true));
  rootRequest.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign,true));
  using var root=rootRequest.CreateSelfSigned(now.AddMinutes(-1),now.AddHours(2));
  var leafRequest=new CertificateRequest("CN=127.0.0.1",leafKey,HashAlgorithmName.SHA256,RSASignaturePadding.Pkcs1);
  var san=new SubjectAlternativeNameBuilder();
  san.AddIpAddress(IPAddress.Loopback);
  leafRequest.CertificateExtensions.Add(san.Build());
  leafRequest.CertificateExtensions.Add(new X509BasicConstraintsExtension(false,false,0,true));
  leafRequest.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment,true));
  leafRequest.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") },false));
  var serial=RandomNumberGenerator.GetBytes(16);
  serial[0] = (byte)((serial[0] & 0x7f) | 1);
  using var leaf=leafRequest.Create(root,now.AddMinutes(-1),now.AddMinutes(75),serial);
  return JsonSerializer.Serialize(new[] { root.ExportCertificatePem(),leaf.ExportCertificatePem() });
 }
}
'@
[Console]::Out.Write([EphemeralLoopbackCertificate]::Create([Console]::In.ReadToEnd()))
`

export function makeWindowsLoopbackCertificate(pwsh) {
  if (!path.isAbsolute(pwsh)) throw Error('Exact certificate tool path required')
  const ephemeralKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
  const rootKey = ephemeralKey()
  const leafKey = ephemeralKey()
  let result
  try {
    result = JSON.parse(execFileSync(pwsh, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', certificateCommand,
    ], {
      input: JSON.stringify([rootKey, leafKey]), stdio: ['pipe','pipe','pipe'],
      encoding: 'utf8', timeout: 15000, maxBuffer: 16384, windowsHide: true,
    }))
    if (!Array.isArray(result) || result.length !== 2 ||
        result.some(pem => typeof pem !== 'string' || pem.length > 4096 ||
          !/^-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----[\r\n]*$/.test(pem))) {
      throw Error('Expected only two bounded public certificates')
    }
    const [root,leaf] = result.map(pem => new X509Certificate(pem))
    if (!root.ca || leaf.ca || !root.verify(root.publicKey) || !leaf.checkIssued(root) ||
        !leaf.verify(root.publicKey) || leaf.subjectAltName !== 'IP Address:127.0.0.1' ||
        leaf.fingerprint256 === root.fingerprint256) throw Error('Wrong isolated root/leaf boundary')
  } catch {
    // No native exception/raw stderr, path, certificate, or private material.
    throw Error('Isolated Windows TLS certificate creation failed')
  }
  return { cert: Buffer.from(result[0]), serverLeaf: result[1], key: leafKey }
}
