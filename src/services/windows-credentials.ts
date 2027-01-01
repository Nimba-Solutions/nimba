/**
 * Windows Credential Manager through advapi32, which has no command line that reads a secret back.
 * It exits 3 when the entry does not exist.
 */
export const windowsScript = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class NimbaKeychain {
  const int Generic = 1, LocalMachine = 2, NotFound = 1168;
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Credential {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int BlobSize; public IntPtr Blob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWriteW(ref Credential credential, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr credential);
  static bool Missing() {
    int error = Marshal.GetLastWin32Error();
    if (error != NotFound) throw new Exception("Credential Manager error " + error);
    return true;
  }
  public static string Read(string target) {
    IntPtr pointer;
    if (!CredReadW(target, Generic, 0, out pointer) && Missing()) return null;
    try {
      Credential value = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
      return Marshal.PtrToStringUni(value.Blob, value.BlobSize / 2);
    } finally { CredFree(pointer); }
  }
  public static void Write(string target, string secret) {
    IntPtr blob = Marshal.StringToHGlobalUni(secret);
    try {
      Credential value = new Credential();
      value.Type = Generic; value.TargetName = target; value.UserName = "nimba"; value.Persist = LocalMachine;
      value.Blob = blob; value.BlobSize = Encoding.Unicode.GetByteCount(secret);
      if (!CredWriteW(ref value, 0)) throw new Exception("Credential Manager error " + Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(blob); }
  }
  public static bool Delete(string target) { return CredDeleteW(target, Generic, 0) || !Missing(); }
}
'@
$target = $env:NIMBA_KEYCHAIN_TARGET
switch ($env:NIMBA_KEYCHAIN_OPERATION) {
  'read' { $secret = [NimbaKeychain]::Read($target); if ($null -eq $secret) { exit 3 }; [Console]::Out.Write($secret) }
  'write' { [NimbaKeychain]::Write($target, [Console]::In.ReadToEnd()) }
  'delete' { if (-not [NimbaKeychain]::Delete($target)) { exit 3 } }
  default { exit 2 }
}`
