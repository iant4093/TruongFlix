' One detail layout for titles, seasons, editions, people and related titles.
' Save a cursor per level so Back always returns to the original selection.
sub addAction(label as string, action as object)
    m.labels.push(label)
    m.actions.push(action)
end sub

' Keep Roku's native LabelList for paging, focus and accessibility. Both
' foregrounds use the same glyph as desktop against black or white.
sub listIcon(node as object, icon as string)
    if icon = "" then return
    node.hdListItemIconUrl = "pkg:/images/" + icon + ".png"
    node.hdListItemIconSelectedUrl = "pkg:/images/" + icon + "-focus.png"
end sub

function detailIcon(action as object) as string
    kind = action.kind
    if kind = "episode"
        if action.ep.watched then return "check"
        return "play"
    end if
    if kind = "play"
        if action.restart = true then return "restart"
        return "play"
    end if
    if kind = "list"
        if m.detail.item.myList then return "check"
        return "plus"
    end if
    if kind = "watched"
        if action.watched then return "eye-off"
        return "eye"
    end if
    if kind = "devices" then return "devices"
    if kind = "people" then return "people"
    if kind = "seasons" or kind = "versions" or kind = "related" then return "queue"
    if kind = "about" then return "info"
    if kind = "manage" then return "more"
    if kind = "catalog" then return "plus"
    return ""
end function

function episodeLayout() as boolean
    return m.detailPage = "episodes" or m.detailPage = "episode" or (m.detailPage = "versions" and m.versionParent = "episode")
end function

sub detailLayout(stage as string)
    episode = stage = "title" and episodeLayout()
    m.top.findNode("episodePanel").visible = episode
    m.top.findNode("titlePanel").visible = not episode
    m.top.findNode("titleProgress").visible = false
    m.top.findNode("titleHint").text = ""
    if stage = "title" then m.list.focusBitmapUri = "pkg:/images/row-focus.9.png"
    if episode
        m.heading.visible = false
        m.list.translation = [533,215]
        m.list.itemSize = [654,58]
        m.list.numRows = 7
        if m.detailPage = "episode"
            m.list.translation = [533,245]
            m.list.numRows = 6
        end if
    else
        m.top.findNode("episodeStill").uri = ""
    end if
end sub

sub detailProgress(prefix as string, item as object, width as integer)
    track = m.top.findNode(prefix+"Progress")
    track.visible = false
    if item.watched = true or item.progress = invalid or item.progress <= 0 then return
    amount = int(width * item.progress)
    if amount > width then amount = width
    m.top.findNode(prefix+"Elapsed").width = amount
    track.visible = true
end sub

sub titleHeader(item as object)
    m.top.findNode("artwork").uri = artwork(item)
    m.top.findNode("panorama").uri = picture(item.backdrop)
    m.top.findNode("fallback").text = item.title
    ' Move the remaining time under the progress bar so ratings and formats fit.
    info = {}
    info.append(item)
    info.delete("hint")
    meta = caption(info)
    hint = ""
    if item.hint <> invalid then hint = item.hint
    m.top.findNode("titleHint").text = hint
    m.top.findNode("summary").text = item.overview
    detailProgress("title", item, 288)
    m.heading.text = item.title
    line = ""
    if item.genres <> invalid and item.genres.count() > 0 then line = item.genres.join("   ·   ")
    if line = "" and item.tagline <> invalid then line = item.tagline
    if item.badges <> invalid and item.badges.count() > 0
        meta += "   ·   " + item.badges.join("   ")
    end if
    m.top.findNode("meta").text = meta
    m.top.findNode("eyebrow").text = line
end sub

sub detailMenu(page as string, cursor = 0 as integer)
    m.detailPage = page
    rows(m.detail.item.title, m.labels, "title")
    if cursor < m.actions.count() then m.list.jumpToItem = cursor
    titleHighlight()
    if m.top.findNode("summary").text = "" and not episodeLayout() and page <> "related"
        m.list.translation = [405,245]
        m.list.numRows = 7
    end if
end sub

sub showTitle(cursor = 0 as integer)
    item = m.detail.item
    m.labels = []
    m.actions = []
    play = m.detail.play
    if play <> invalid
        label = "Play"
        if play.resume > 0 then label = "Resume"
        if play.type = "episode"
            hint = play.label
            if m.detail.episodes <> invalid
                for each ep in m.detail.episodes
                    if ep.id = play.id
                        hint = episodeCode(ep)
                        exit for
                    end if
                end for
            end if
            label += "    " + hint
        end if
        addAction(label,{kind:"play", target:play, startAt:play.resume})
        if play.resume > 0 then addAction("Play from beginning",{kind:"play",target:play,startAt:0,restart:true})
    end if
    if m.detail.episodes <> invalid and m.detail.episodes.count() > 0
        addAction("Episodes and seasons", {kind:"seasons"})
    end if
    if m.detail.versions <> invalid and m.detail.versions.count() > 1
        addAction("Choose version",{kind:"versions",versions:m.detail.versions,media:"movie"})
    end if
    if item.myList <> invalid
        if item.myList then label = "Remove from My List" else label = "Add to My List"
        addAction(label,{kind:"list"})
    end if
    if m.profile.generation <> invalid and play <> invalid and item.kind = "movie"
        if item.watched then label = "Mark as unwatched" else label = "Mark as watched"
        addAction(label,{kind:"watched",target:play,watched:item.watched})
    end if
    if m.detail.collection <> invalid and m.detail.collection.items.count() > 0
        addAction(m.detail.collection.name,{kind:"related",items:m.detail.collection.items,heading:m.detail.collection.name})
    end if
    if m.detail.similar <> invalid and m.detail.similar.count() > 0
        addAction("More like this",{kind:"related",items:m.detail.similar,heading:"More like this"})
    end if
    people = []
    if m.detail.crew <> invalid then people.append(m.detail.crew)
    if m.detail.people <> invalid then people.append(m.detail.people)
    if people.count() = 0 and m.detail.cast <> invalid
        for each name in m.detail.cast
            people.push({name:name})
        end for
    end if
    if people.count() > 0 then addAction("Cast and crew",{kind:"people",people:people})
    if item.overview <> "" or item.tagline <> invalid or item.rtScore <> invalid or item.metacritic <> invalid
        addAction("About this title",{kind:"about"})
    end if
    if m.discovery and item.tmdbId <> invalid and item.tmdbId > 0 then addAction("Discover, rate and follow", {kind:"catalog"})
    if m.library.menus = true then addAction("Library options",{kind:"manage"})
    if play <> invalid and m.playersAvailable = true then addAction("Play on another device",{kind:"devices",target:play})
    if m.labels.count() = 0 then addAction("Back to library",{kind:"close"})
    detailMenu("main",cursor)
end sub

function seasonName(number as integer) as string
    if number = 0 then return "Specials"
    return "Season " + number.toStr()
end function

sub showSeasons(cursor = -1 as integer)
    m.labels = []
    m.actions = []
    counts = {}
    for each ep in m.detail.episodes
        id = ep.season.toStr()
        if not counts.doesExist(id) then counts[id] = 0
        counts[id] += 1
    end for
    initial = 0
    for each ep in m.detail.episodes
        id = ep.season.toStr()
        if counts.doesExist(id)
            label = seasonName(ep.season) + "    ·    " + counts[id].toStr()
            if counts[id] = 1 then label += " episode" else label += " episodes"
            counts.delete(id)
            if m.detail.seasonRatings <> invalid and m.detail.seasonRatings.doesExist(id)
                label += "     ·     IMDb " + m.detail.seasonRatings[id].toStr()
            end if
            addAction(label,{kind:"season",season:ep.season})
        end if
        if m.detail.play <> invalid and m.detail.play.id = ep.id then initial = m.actions.count()-1
    end for
    if cursor < 0 then cursor = initial
    detailMenu("seasons",cursor)
end sub

function episodeCode(ep as object) as string
    return "S" + ep.season.toStr() + ":E" + ep.episode.toStr()
end function

function episodeTitle(ep as object) as string
    if ep.title = invalid or ep.title = "" then return "Episode " + ep.episode.toStr()
    return ep.title
end function

function episodeName(ep as object) as string
    name = episodeTitle(ep)
    if left(name,len(m.detail.item.title)) = m.detail.item.title then return name
    return episodeCode(ep) + "    " + name
end function

sub showEpisodes(cursor = -1 as integer)
    m.labels = []
    m.actions = []
    initial = 0
    for each ep in m.detail.episodes
        if ep.season = m.season
            if m.detail.play <> invalid and m.detail.play.id = ep.id then initial = m.actions.count()
            label = episodeTitle(ep)
            if label <> "Episode " + ep.episode.toStr() then label = ep.episode.toStr() + ".  " + label
            if not ep.watched and ep.progress <> invalid and ep.progress > 0
                label += "   ·   " + int(ep.progress*100).toStr() + "%"
            end if
            addAction(label,{kind:"episode",ep:ep})
        end if
    end for
    if cursor < 0 then cursor = initial
    detailMenu("episodes",cursor)
end sub

sub showEpisode()
    ep = m.episode
    m.labels = []
    m.actions = []
    target = {type:"episode",id:ep.id,label:episodeName(ep)}
    if ep.progress > 0 and not ep.watched
        addAction("Resume",{kind:"play",target:target})
        addAction("Play from beginning",{kind:"play",target:target,startAt:0,restart:true})
    else
        addAction("Play",{kind:"play",target:target,startAt:0})
    end if
    if ep.versions <> invalid and ep.versions.count()>1
        addAction("Choose version",{kind:"versions",media:"episode",versions:ep.versions})
    end if
    if m.profile.generation <> invalid
        if ep.watched then label = "Mark as unwatched" else label = "Mark as watched"
        addAction(label,{kind:"watched",target:target,watched:ep.watched})
    end if
    if m.library.menus = true then addAction("Library options",{kind:"manage",episode:ep.id})
    if m.playersAvailable = true
        target.resume = ep.resume
        addAction("Play on another device",{kind:"devices",target:target})
    end if
    detailMenu("episode",m.episodeAction)
end sub

sub showVersions(action as object)
    m.labels = []
    m.actions = []
    m.versionParent = m.detailPage
    for each copy in action.versions
        label = copy.label
        if copy.watched then label += "   ·   Watched"
        addAction(label,{kind:"play",target:{type:action.media,id:copy.id,label:label}})
    end for
    detailMenu("versions")
end sub

sub episodePreview(ep as object)
    item = m.detail.item
    series = item.title
    heading = m.top.findNode("episodeHeading")
    if m.detailPage = "episodes"
        heading.text = seasonName(ep.season)
        m.status.text = "OK for episode details    ·    Play to start    ·    Back to seasons"
    else
        series += "   ·   " + seasonName(ep.season)
        heading.text = episodeTitle(ep)
        if m.detailPage = "versions" then heading.text = "Choose version"
    end if
    m.top.findNode("episodeSeries").text = series
    uri = picture(ep.still)
    if uri = "" then uri = picture(item.backdrop)
    if uri = "" then uri = artwork(item)
    m.top.findNode("episodeStill").uri = uri
    m.top.findNode("panorama").uri = picture(item.backdrop)
    detailProgress("episode", ep, 408)
    meta = episodeCode(ep)
    if ep.runtime <> invalid and ep.runtime > 0 then meta += "   ·   " + ep.runtime.toStr() + " min"
    if ep.watched
        meta += "   ·   Watched"
    else if m.detailPage <> "episodes" and ep.progress <> invalid and ep.progress > 0
        meta += "   ·   " + int(ep.progress*100).toStr() + "%"
    end if
    m.top.findNode("episodeMeta").text = meta
    summary = ""
    if ep.overview <> invalid then summary = ep.overview
    m.top.findNode("episodeSummary").text = summary
end sub

sub titleHighlight()
    if m.stage = "serverSettings" and m.task = invalid
        serverSettingHint()
        return
    end if
    if m.stage = "activity" and m.task = invalid
        activityHighlight()
        return
    end if
    if m.stage = "panel"
        menuHighlight()
        return
    end if
    if m.stage <> "title" or m.detail = invalid or m.task <> invalid then return
    i = m.list.itemFocused
    if i < 0 or i >= m.actions.count() then return
    action = m.actions[i]
    m.status.text = "Play to start    ·    Back to return"
    if episodeLayout()
        if m.detailPage = "episodes" then episodePreview(action.ep) else episodePreview(m.episode)
        return
    else if m.detailPage = "related" and action.item <> invalid
        titleHeader(action.item)
        m.status.text = m.related.heading
        return
    end if
    titleHeader(m.detail.item)
    if m.detailPage = "people" and action.person <> invalid
        person = action.person
        m.top.findNode("titleProgress").visible = false
        m.top.findNode("titleHint").text = ""
        if picture(person.photo) <> "" then m.top.findNode("artwork").uri = picture(person.photo)
        m.heading.text = person.name
        if person.role <> invalid then m.top.findNode("meta").text = person.role
        m.top.findNode("summary").text = "Find other titles in your library featuring " + person.name + "."
        m.status.text = "OK to see titles"
    else if m.detailPage = "seasons"
        m.status.text = "OK to browse episodes    ·    Back to title"
    end if
end sub

sub relatedTitles(value as object, cursor = 0 as integer)
    m.related = value
    m.labels = []
    m.actions = []
    for each item in value.items
        if item.key <> m.detail.item.key
            addAction(item.title + "     ·     " + caption(item), {kind:"title",item:item})
        end if
    end for
    if m.labels.count() = 0
        showTitle(m.titleCursor)
        m.status.text = "No other matching titles yet."
        return
    end if
    detailMenu("related", cursor)
end sub

sub description()
    item = m.detail.item
    message = ""
    if item.tagline <> invalid and item.tagline <> "" then message = item.tagline + chr(10) + chr(10)
    if item.overview <> invalid then message += item.overview
    message += chr(10) + chr(10) + caption(item)
    if item.rtScore <> invalid then message += "   ·   RT " + item.rtScore.toStr() + "%"
    if item.metacritic <> invalid then message += "   ·   Metacritic " + item.metacritic.toStr()
    if item.status <> invalid then message += chr(10) + item.status
    if item.nextAir <> invalid then message += "   ·   " + item.nextAir
    dialog = createObject("roSGNode","Dialog")
    dialog.title = item.title
    dialog.message = message
    dialog.buttons = ["Done"]
    dialog.observeField("buttonSelected","closeInfo")
    m.top.dialog = dialog
end sub

sub closeInfo()
    if m.top.dialog <> invalid then m.top.dialog.close = true
end sub

' Play always starts the displayed video. Only OK may change the library.
sub playTitle(i as integer)
    if i < 0 or i >= m.actions.count() then return
    action = m.actions[i]
    if action.kind = "title"
        m.quickPlay = true
        titleChoice(i)
    else if action.kind = "episode"
        ep = action.ep
        playItem({type:"episode",id:ep.id,label:episodeName(ep)})
    else if action.kind = "play"
        playItem(action.target,action.startAt)
    else if m.detailPage = "episode"
        first = m.actions[0]
        playItem(first.target,first.startAt)
    else if m.detail.play <> invalid
        playItem(m.detail.play,m.detail.play.resume)
    end if
end sub

sub titleChoice(i as integer)
    if i < 0 or i >= m.actions.count() then return
    action = m.actions[i]
    if m.detailPage = "main" then m.titleCursor = i
    if m.detailPage = "episode" then m.episodeAction = i
    if action.kind = "devices"
        openRemotes(action.target)
    else if action.kind = "catalog"
        openMenus({view:"catalog.title",id:m.detail.item.tmdbId,kind:m.detail.item.kind},"title")
    else if action.kind = "manage"
        source = "title"
        if action.episode <> invalid then source = "episode"
        openMenus({view:"library.title",item:m.detail.item.key,episode:action.episode},source)
    else if action.kind = "list"
        item = m.detail.item
        id = val(item.key.tokenize("-")[1])
        request("mylist", {profile:m.profile.id, key:m.key, kind:item.kind, id:id, value:not item.myList})
    else if action.kind = "watched"
        request("watched",{profile:m.profile.id,key:m.key,generation:m.profile.generation,type:action.target.type,id:action.target.id,watched:not action.watched})
    else if action.kind = "seasons"
        showSeasons()
    else if action.kind = "season"
        m.seasonCursor = i
        m.season = action.season
        showEpisodes()
    else if action.kind = "episode"
        m.episodeCursor = i
        m.episodeAction = 0
        m.episode = action.ep
        showEpisode()
    else if action.kind = "versions"
        showVersions(action)
    else if action.kind = "people"
        m.labels = []
        m.actions = []
        for each person in action.people
            label = person.name
            if person.role <> invalid and person.role <> "" then label += "    ·    " + person.role
            addAction(label,{kind:"person",person:person})
        end for
        detailMenu("people")
    else if action.kind = "person"
        m.personName = action.person.name
        request("shelves/browse",{profile:m.profile.id,key:m.key,selections:{person:m.personName},person:m.personName})
    else if action.kind = "related"
        relatedTitles(action)
    else if action.kind = "title"
        m.relatedCursor = i
        request("title",invalid,m.query+"&item="+action.item.key)
    else if action.kind = "about"
        description()
    else if action.kind = "play"
        playItem(action.target,action.startAt)
    else
        showLibrary()
    end if
end sub

sub titleBack()
    if m.detailPage = "main"
        if m.titleStack.count() > 0
            parent = m.titleStack.pop()
            m.detail = parent.detail
            m.titleCursor = parent.parent
            relatedTitles(parent.related,parent.cursor)
        else if m.menuTitle
            m.menuTitle = false
            paintMenu()
        else
            showLibrary()
        end if
    else if m.detailPage = "episode"
        showEpisodes(m.episodeCursor)
    else if m.detailPage = "episodes"
        showSeasons(m.seasonCursor)
    else if m.detailPage = "versions" and m.versionParent = "episode"
        showEpisode()
    else
        showTitle(m.titleCursor)
    end if
end sub
