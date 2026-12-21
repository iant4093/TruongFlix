import AVKit
import SwiftUI

private struct Login: Decodable { var token: String }
private struct Grant: Decodable { var key: String }
private struct Profile: Decodable, Identifiable {
  let id: Int
  let name: String
  let locked: Bool
}
private struct Title: Decodable, Identifiable {
  var id: String { key }
  let key: String
  let title: String
  let year: Int?
  let poster: String?
  let overview: String?
}
private struct Catalog: Decodable { let all: [Title] }
private struct Episode: Decodable, Identifiable {
  let id: Int
  let season: Int
  let episode: Int
  let title: String
  let watched: Bool?
}
private struct Play: Decodable {
  let id: Int
  let type: String
  let label: String
  let resume: Double
}
private struct Detail: Decodable {
  let play: Play?
  let item: Title
  let episodes: [Episode]
}
private struct Stream: Decodable {
  let url: String
  let token: String
  let start: Double
  let offset: Double
  let duration: Double
}
private struct Status: Decodable {
  var ok: Bool?
  var blocked: String?
}
private struct Failure: Decodable, LocalizedError {
  let error: String
  var errorDescription: String? { error }
}
private struct Connection {
  var base: URL
  var token = ""
  var profile = 0
  var key = ""
  var query: String { "?profile=\(profile)&key=\(key)" }
  func call<T: Decodable>(_ route: String, _ body: [String: Any]? = nil) async throws -> T {
    guard let url = URL(string: "/api" + route, relativeTo: base) else { throw URLError(.badURL) }
    var request = URLRequest(url: url)
    request.setValue("TruongFlix Apple TV", forHTTPHeaderField: "User-Agent")
    request.setValue(token, forHTTPHeaderField: "X-TF-Token")
    if let body {
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let (data, response) = try await URLSession.shared.data(for: request)
    if (response as? HTTPURLResponse)?.statusCode != 200 {
      if let failure = try? JSONDecoder().decode(Failure.self, from: data) { throw failure }
      throw URLError(.badServerResponse)
    }
    return try JSONDecoder().decode(T.self, from: data)
  }
}

private struct Movie: Identifiable {
  var id: String { stream.token }
  let target: Play
  let stream: Stream
  let player: AVPlayer
  let connection: Connection
}
private struct Playback: View {
  let movie: Movie
  @Environment(\.dismiss) private var dismiss
  @State private var last = Date()
  func report(stopping: Bool) async throws {
    let p = movie.player
    let stream = movie.stream
    let duration = p.currentItem?.duration.seconds ?? 0
    let time = p.currentTime().seconds
    let elapsed = min(12, Date().timeIntervalSince(last))
    last = Date()
    let c = movie.connection
    let target = movie.target
    if time.isFinite && time > 0 {
      let result: Status = try await c.call(
        "/progress",
        [
          "profile": c.profile, "key": c.key, "token": stream.token, "type": target.type,
          "id": target.id, "time": time + stream.offset,
          "duration": duration.isFinite
            ? max(stream.duration, duration + stream.offset) : stream.duration,
          "watched": p.rate > 0 ? elapsed : 0,
        ])
      if result.blocked != nil { dismiss() }
    }
    if stopping { let _: Status = try await c.call("/stop", ["token": stream.token]) }
  }
  var body: some View {
    VideoPlayer(player: movie.player).ignoresSafeArea()
      .onAppear {
        if movie.stream.start > movie.stream.offset {
          movie.player.seek(
            to: CMTime(seconds: movie.stream.start - movie.stream.offset, preferredTimescale: 600))
        }
        movie.player.play()
      }
      .onReceive(
        NotificationCenter.default.publisher(
          for: .AVPlayerItemDidPlayToEndTime, object: movie.player.currentItem)
      ) { _ in dismiss() }
      .task {
        do {
          while !Task.isCancelled {
            try await Task.sleep(for: .seconds(8))
            try await report(stopping: false)
          }
        } catch is CancellationError {} catch { dismiss() }
      }
      .onDisappear {
        movie.player.pause()
        Task { try? await report(stopping: true) }
      }
  }
}
private struct Library: View {
  @AppStorage("server") private var address = ""
  @State private var code = ""
  @State private var pin = ""
  @State private var server: Connection?
  @State private var profiles = [Profile]()
  @State private var locked: Profile?
  @State private var titles: [Title]?
  @State private var selected: Detail?
  @State private var movie: Movie?
  @State private var busy = false
  @State private var error = ""
  private func perform(_ action: @escaping @MainActor () async throws -> Void) {
    guard !busy else { return }
    busy = true
    error = ""
    Task { @MainActor in
      defer { busy = false }
      do { try await action() } catch { self.error = error.localizedDescription }
    }
  }
  func connect() {
    perform {
      guard let url = URL(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
        url.host != nil, ["https", "http"].contains(url.scheme ?? ""), url.user == nil
      else { throw URLError(.badURL) }
      var c = Connection(base: url)
      let login: Login = try await c.call("/login", ["code": code])
      c.token = login.token
      profiles = try await c.call("/profiles")
      server = c
      code = ""
    }
  }
  func choose(_ p: Profile) {
    perform {
      guard var c = server else { return }
      c.profile = p.id
      c.key = ""
      if p.locked {
        let g: Grant = try await c.call("/unlock", ["profile": p.id, "pin": pin])
        c.key = g.key
      }
      let catalog: Catalog = try await c.call("/library" + c.query)
      server = c
      locked = nil
      pin = ""
      titles = catalog.all
    }
  }
  func start(_ target: Play) {
    perform {
      guard let c = server else { return }
      let s: Stream = try await c.call(
        "/play",
        [
          "profile": c.profile, "key": c.key, "type": target.type, "id": target.id,
          "formats": ["mp4:h264:aac"],
        ])
      guard let url = URL(string: s.url, relativeTo: c.base)?.absoluteURL else {
        throw URLError(.badURL)
      }
      movie = Movie(target: target, stream: s, player: AVPlayer(url: url), connection: c)
    }
  }
  @ViewBuilder var body: some View {
    VStack(alignment: .leading, spacing: 32) {
      HStack {
        Text("TRUONGFLIX").font(.title.bold()).foregroundStyle(.red)
        Spacer()
        if busy { ProgressView() }
      }
      if !error.isEmpty { Text(error).foregroundStyle(.orange) }
      if let selected {
        HStack(alignment: .top, spacing: 54) {
          if let path = selected.item.poster, let url = URL(string: path) {
            AsyncImage(url: url) { img in
              img.resizable().scaledToFit()
            } placeholder: {
              Color.gray.opacity(0.15)
            }.frame(width: 360, height: 540)
          }
          VStack(alignment: .leading, spacing: 32) {
            Text(selected.item.title).font(.title.bold())
            Text(selected.item.overview ?? "").lineLimit(3)
            if let target = selected.play {
              Button(target.resume > 0 ? "Resume" : "Play") { start(target) }
            }
            List(selected.episodes) { e in
              Button("S\(e.season) E\(e.episode)    " + e.title) {
                start(Play(id: e.id, type: "episode", label: e.title, resume: 0))
              }
            }
          }
        }.onExitCommand { self.selected = nil }
      } else if let titles {
        Button("Switch profile") { self.titles = nil }
        ScrollView {
          LazyVGrid(columns: [GridItem(.adaptive(minimum: 260), spacing: 42)], spacing: 52) {
            ForEach(titles) { title in
              Button {
                perform {
                  if let c = server {
                    selected = try await c.call("/title" + c.query + "&item=" + title.key)
                  }
                }
              } label: {
                VStack(alignment: .leading) {
                  if let path = title.poster, let url = URL(string: path) {
                    AsyncImage(url: url) { image in
                      image.resizable().scaledToFill()
                    } placeholder: {
                      Color.gray.opacity(0.1)
                    }.frame(width: 245, height: 367).clipped().cornerRadius(12)
                  }
                  Text(title.title).lineLimit(2).frame(width: 245, height: 85, alignment: .leading)
                    .font(.caption)
                }
              }.buttonStyle(.card)
            }
          }.padding(40)
        }.onExitCommand { self.titles = nil }
      } else if let locked {
        SecureField("Profile PIN", text: $pin).keyboardType(.numberPad)
        Button("Unlock " + locked.name) { choose(locked) }.onExitCommand {
          self.locked = nil
          pin = ""
        }
      } else if server != nil {
        Text("Who’s watching?").font(.title)
        ForEach(profiles) { p in Button(p.name) { if p.locked { locked = p } else { choose(p) } } }
        Button("Sign out") {
          server = nil
          profiles = []
        }
      } else {
        Text("Use HTTPS or a trusted home network.")
        TextField("Server address including port", text: $address).keyboardType(.URL)
          .textInputAutocapitalization(.never)
        SecureField("Access code", text: $code).keyboardType(.numberPad)
        Button("Connect") { connect() }
      }
      Spacer()
    }.padding(60).disabled(busy).fullScreenCover(item: $movie) { Playback(movie: $0) }
  }
}
@main struct TruongFlix: App {
  var body: some Scene { WindowGroup { Library().preferredColorScheme(.dark) } }
}
