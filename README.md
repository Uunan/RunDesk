# RunDesk

**RunDesk**, herhangi bir Linux sunucusuna tek komutla kurulabilen, belirlediğiniz portta `systemd` servisi olarak 7/24 çalışan, arayüzü %100 yerli web koduyla anlık çalışan ve arkasında gerçek Linux çekirdeği üzerinde **Firefox, VS Code, Antigravity** ve diğer Linux uygulamalarını 60 FPS akıcılıkla çalıştırabilen hibrit bir sanal masaüstü platformudur.

## Özellikler

- **%100 Kodla Anlık Masaüstü Kabuğu:** Klasik VNC/RDP gibi tam ekran pikselleşen masaüstü yerine; masaüstü, ikonlar, dock, pencere çerçeveleri, Dosya Gezgini, Açık/Koyu tema geçişleri ve özel duvar kağıtları tarayıcıda yerli DOM hızıyla çalışır.
- **%100 Web-Native VS Code Motoru (`code serve-web`):** Sunucuda kurulu olan resmi VS Code, video akışı veya gecikmeli uzak imleç olmadan doğrudan pencere çerçevemiz içinde yerli DOM hızında çalışır.
- **Düşük Gecikmeli 60 FPS Linux GUI Akışı (WebRTC H.264 + `RTCDataChannel` / Eco / MJPEG / WebCodecs):** **Firefox**, **Antigravity**, **Chrome**, **GIMP**, **VLC** ve diğer Linux X11 uygulamaları varsayılan olarak düşük gecikmeli WebRTC (`x264enc` + `RTCDataChannel`) ile akar; Ayarlar → Akış & Kalite altından boşta CPU tasarruflu `WebRTC Eco`, klasik `MJPEG` veya HTTPS üzerinde keskin `WebCodecs High 4:4:4` seçilebilir.
- **Gerçek Linux Terminali:** Sıfır C++ derleme gerektiren yerleşik PTY köprüsü ile `bash`/`zsh` kabuğu doğrudan sunucunuzda çalışır.
- **Tek VDS'te Bağımsız Sanal Masaüstleri:** `?desktop=<ad>` üzerinden her biri izole dosya sistemi, tema, duvar kağıdı ve uygulama profiline sahip sınırsız sanal masaüstü.
- **Çoklu Ekran & Ekran Koruyucu:** `?display=2` ikinci monitör desteği, animasyonlu Tema & Kilit ekranı ve yapılandırılabilir ekran koruyucu.
- **Tek Port + Oturum Koruması:** İmzalı `HttpOnly` oturum çerezi, parola koruması ve `systemd` servis yönetimi.

---

## Hızlı Kurulum (Ubuntu / Debian Sunucu)

```bash
# 1. Global olarak kurun
npm install -g rundesk

# 2. Yapılandırma dosyasını oluşturun (port, parola, veri dizini)
rundesk init

# 3. Linux GUI çalışma ortamını ve Firefox'u kurun (Ubuntu/Debian)
rundesk setup-linux --with-firefox

# 4. 7/24 çalışan systemd servisini kurun ve başlatın
rundesk service install
```

Ardından tarayıcınızdan `http://<SUNUCU-IP>:4800` adresine bağlanın.

---

## CLI Komutları

| Komut | Açıklama |
| --- | --- |
| `rundesk start [--port 4800] [--config path]` | Sunucuyu başlatır |
| `rundesk init` | Etkileşimli yapılandırma sihirbazı |
| `rundesk setup-linux [--with-firefox] [--with-vscode]` | Gerekli Linux X11/ses/GStreamer bağımlılıklarını kurar |
| `rundesk service install \| start \| stop \| restart \| status \| logs` | `systemd` servisini yönetir |
| `rundesk passwd <yeni-parola>` | Yönetici parolasını günceller |
| `rundesk doctor` | Sunucu, port ve GUI bağımlılıklarını teşhis eder |

---

## Yapılandırma Dosyası (`config.json`)

Varsayılan konum: `/etc/rundesk/config.json` (root) veya `~/.config/rundesk/config.json`.

```json
{
  "name": "RunDesk",
  "host": "0.0.0.0",
  "port": 4800,
  "dataDir": "/var/lib/rundesk",
  "trustProxy": true,
  "auth": {
    "enabled": true,
    "username": "admin",
    "passwordHash": "scrypt:...",
    "sessionSecret": "..."
  },
  "desktop": {
    "defaultTheme": "dark",
    "defaultWallpaper": "mono-peaks",
    "allowMultiDesktop": true,
    "filesystemMode": "isolated",
    "hostRootPath": "/root"
  },
  "linuxApps": {
    "enabled": true,
    "fps": 45,
    "quality": 4,
    "audio": true,
    "allowInstall": true
  }
}
```

## Lisans

MIT © Uunan
